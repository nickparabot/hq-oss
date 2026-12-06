/**
 * Setting up this phone for a business through Muchiround Visa (HQ D11 A-V2; spec v1.1 Flow 2
 * steps 6-7, AC-88, AC-91, AC-94; docs/protocol/pairing.md section 10; Security SR-38, SR-41).
 *
 *   0. checkMembership(org): refresh grant with organization_id only. 403 MFA -> the two-step
 *      screen BEFORE any key exists; not a member -> "isn't a member any more".
 *   1. Keys exactly as CLI pairing (AC-4): transport key T (signs device tokens) and Class 3
 *      approval key A, hardware only; the Class 3 prompt signs a consent digest (client-side gate).
 *   2. POST pair/visa/challenge with hq-visa-pair+jwt {stage:"challenge", jwk:T} -> challenge c.
 *   3. Visa sign-in (Auth Tab, prompt=login) with nonce = registrationNonce(c, jkt(T)) and
 *      resource = the tenant origin, so the ID token names this key and is fresh (auth_time).
 *   4. Tenant token: refresh grant with organization_id + resource=origin (spike F-1), checked on
 *      the phone first (F-2 generic org resource refused, F-3 organization_id == this org).
 *   5. POST pair/visa with hq-visa-pair+jwt {stage:"register", jwk:T, approval_jwk:A, name,
 *      nonce:c, ath:b64url(SHA-256(tenant token))}, body {visa_token, id_token}.
 *   6. 201 -> a PENDING record: approver "ops" (first owner phone, 30 min), "owner" (10 min), or
 *      "recovery" (the business has no active owner phone any more: AC-104, 72 h, no human step).
 *
 * `auth_stale` (the connector found the sign-in older than 5 min) re-runs steps 2-5 once with the
 * same keys (spec Flow 2: "silently re-runs sign-in once"); the challenge is burned on any reject.
 * On every failure both keys are deleted. Tokens are memory only: never stored, never logged.
 */
import { readJson, type HttpFetch } from '../backends/client'
import type { BackendRecord, BackendStore } from '../backends/store'
import { b64urlEncode, sha256, ascii, utf8 } from '../pairing/bytes'
import { discardKeys } from '../pairing/flow'
import { aliasFor, InsecureKeyError, isHardwareLevel, type BiometricPromptText, type DeviceKeyBackend, type PublicKeyInfo } from '../pairing/key-api'
import { canonicalDeviceName, compactJws, jwkOf, jwkThumbprint, shortFingerprint, TOKEN_LIFETIME_S, type PublicJwk } from '../pairing/protocol'
import type { Business, VisaRole } from './businesses'
import type { SignInOptions, SignInResult, TenantToken } from './client'
import { VisaError } from './errors'
import { registrationNonce } from './pkce'

export const VISA_PAIR_TYP = 'hq-visa-pair+jwt'
export const VISA_PAIR_HEADER_JSON = '{"alg":"ES256","typ":"hq-visa-pair+jwt"}'
export const VISA_PAIR_HEADER_B64 = b64urlEncode(utf8(VISA_PAIR_HEADER_JSON))
/** pairing.md 10.2: two JWKs and a name; every other hq JWS stays at 1000. */
export const VISA_PAIR_PAYLOAD_MAX = 2000
export const VISA_API = {
  challenge: '/api/plugins/hq/pair/visa/challenge',
  pair: '/api/plugins/hq/pair/visa'
} as const

export type VisaPairErrorCode =
  | 'mfa_required'
  | 'not_member'
  | 'visa_disabled'
  | 'owner_not_enrolled'
  // AC-104: a recovery phone is pending for 72 h; the code stays for older connectors that
  // still answer 409 to a recovery (this app can then say the honest thing).
  | 'owner_recovery_unsupported'
  | 'key_already_registered'
  | 'challenge_unavailable'
  | 'too_many_pending'
  | 'rate_limited'
  | 'kid_unknown'
  | 'auth_stale'
  | 'clock'
  | 'rejected'
  | 'unauthorized'
  | 'origin_mismatch'
  | 'network'
  | 'server'

export class VisaPairError extends Error {
  readonly code: VisaPairErrorCode
  constructor(code: VisaPairErrorCode, detail?: string) {
    super(detail ? `${code}: ${detail}` : code)
    this.name = 'VisaPairError'
    this.code = code
  }
}

/** Spec v1.1 Flow 2 error table. `business` is the organization's display name. */
export function visaPairErrorText(code: VisaPairErrorCode, business: string): string {
  switch (code) {
    case 'mfa_required':
      return `Your account needs two-step protection before you can use ${business}.`
    case 'not_member':
    case 'rejected':
      return `Your account isn't a member of ${business} any more. Ask the owner.`
    case 'visa_disabled':
      return `${business} needs an update before this phone can join. Muchiround has been told.`
    case 'owner_not_enrolled':
      return `${business} has no owner phone yet. The owner sets up her phone first, then she can approve yours.`
    case 'owner_recovery_unsupported':
      return `${business} has no owner phone any more, and this backend is too old to recover one on its own. The server needs its Muchiround HQ connector updated, then this will work.`
    case 'key_already_registered':
      return 'This phone key is already registered on that business. Try again.'
    case 'challenge_unavailable':
      return 'That took too long. Start again.'
    case 'too_many_pending':
      return `Too many phones are waiting for the owner of ${business}. Try again later.`
    case 'rate_limited':
      return 'Too many attempts. Wait a minute, then try again.'
    case 'kid_unknown':
      return "Couldn't check your sign-in. Muchiround has been told."
    case 'auth_stale':
      return 'Please sign in again to set up this phone.'
    case 'clock':
      return "Your phone's date and time are wrong. Fix them in Settings, then try again."
    case 'unauthorized':
      return 'The business refused this phone. Check the phone clock and try again.'
    case 'origin_mismatch':
      return 'The business answered for a different address. Set-up stopped.'
    case 'network':
      return "Can't reach this business right now. Check your connection and try again."
    default:
      return 'The business had a problem. Try again in a moment.'
  }
}

/** The Visa client calls this flow needs (VisaClient in the app; a fake in tests). */
export interface VisaPairClient {
  signIn(opts?: SignInOptions): Promise<SignInResult>
  tenantToken(organizationId: string, resource: string): Promise<TenantToken>
  checkMembership(organizationId: string): Promise<void>
}

export interface VisaPairDeps {
  keys: DeviceKeyBackend
  fetch: HttpFetch
  store: Pick<BackendStore, 'put'>
  visa: VisaPairClient
  nowSeconds?: () => number
  /** Tests without a biometric only (never in the app). */
  skipBiometric?: boolean
}

export interface PreparedVisaPairing {
  backendId: string
  name: string
  transport: PublicKeyInfo
  jwk: PublicJwk
  approvalJwk: PublicJwk
  jkt: string
  fingerprint: string
}

export interface VisaPairResult {
  record: BackendRecord
  role: VisaRole
  approver: PairApprover
  /** Unix seconds. */
  pendingUntil: number
}

/** Who the new phone waits for: Muchiround ops (first owner phone), an owner phone, or nobody
 *  at all — a recovery (AC-104) activates by itself after 72 h. */
export type PairApprover = 'ops' | 'owner' | 'recovery'

/** AC-104: the connector's recovery delay, and the most the app will ever show as a countdown. */
export const RECOVERY_DELAY_S = 72 * 3600

/** What the approval key signs before set-up (client-side Class 3 gate; not sent). */
export function visaConsentMessage(business: Business, jkt: string, name: string): Uint8Array {
  return sha256(utf8(`hq-visa-pair-consent:v1\n${business.origin}\n${business.orgId}\n${jkt}\n${name}`))
}

/** Step 0. Maps Visa's 403s to this flow's codes; other Visa errors pass through. */
export async function checkBusinessAccess(business: Business, visa: Pick<VisaPairClient, 'checkMembership'>): Promise<void> {
  try {
    await visa.checkMembership(business.orgId)
  } catch (e) {
    if (e instanceof VisaError && e.code === 'mfa_required') throw new VisaPairError('mfa_required')
    if (e instanceof VisaError && (e.code === 'not_member' || e.code === 'forbidden')) throw new VisaPairError('not_member')
    throw e
  }
}

/** Step 1: keys + Class 3 consent. Separate so the screen can show the code before Visa opens. */
export async function prepareVisaPairing(business: Business, rawName: string, deps: VisaPairDeps, prompt: BiometricPromptText): Promise<PreparedVisaPairing> {
  const name = canonicalDeviceName(rawName)
  const backendId = deps.keys.randomBytes(12)
  try {
    const transport = await deps.keys.generateKey(aliasFor('transport', backendId), 'transport')
    if (!isHardwareLevel(transport.securityLevel)) throw new InsecureKeyError()
    const jwk = jwkOf(transport)
    const jkt = jwkThumbprint(jwk)
    const approval = await deps.keys.generateKey(aliasFor('approval', backendId), 'approval')
    if (!isHardwareLevel(approval.securityLevel)) throw new InsecureKeyError()
    const approvalJwk = jwkOf(approval)
    // The connector stores A as this device's approval key (owner approvals later, SR-41).
    if (!deps.skipBiometric) {
      await deps.keys.signWithBiometric(aliasFor('approval', backendId), b64urlEncode(visaConsentMessage(business, jkt, name)), prompt)
    }
    return { backendId, name, transport, jwk, approvalJwk, jkt, fingerprint: shortFingerprint(jwk) }
  } catch (error) {
    await discardKeys(deps.keys, backendId)
    throw error
  }
}

export function athOf(visaToken: string): string {
  return b64urlEncode(sha256(ascii(visaToken)))
}

function jti(keys: DeviceKeyBackend): string {
  return keys.randomBytes(18)
}

/** Payloads exactly as pairing.md 10.2 (and connector/tests/hqclient.py). */
export function challengePayload(origin: string, jwk: PublicJwk, now: number, id: string): Record<string, unknown> {
  return { stage: 'challenge', jwk, aud: origin, iat: now, exp: now + TOKEN_LIFETIME_S, jti: id }
}

export function registerPayload(
  origin: string,
  p: { jwk: PublicJwk; approvalJwk: PublicJwk; name: string; challenge: string; visaToken: string },
  now: number,
  id: string
): Record<string, unknown> {
  return {
    stage: 'register',
    jwk: p.jwk,
    approval_jwk: p.approvalJwk,
    name: p.name,
    nonce: p.challenge,
    ath: athOf(p.visaToken),
    aud: origin,
    iat: now,
    exp: now + TOKEN_LIFETIME_S,
    jti: id
  }
}

interface Reply {
  status: number
  body: Record<string, unknown>
}

async function post(deps: VisaPairDeps, url: string, token: string, json?: Record<string, unknown>): Promise<Reply> {
  let res
  try {
    res = await deps.fetch(url, {
      method: 'POST',
      headers: json ? { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } : { Authorization: `Bearer ${token}` },
      body: json ? JSON.stringify(json) : undefined
    })
  } catch (error) {
    throw new VisaPairError('network', error instanceof Error ? error.name : undefined)
  }
  let body: Record<string, unknown> = {}
  try {
    const parsed = await readJson(res)
    body = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
  } catch {
    body = {}
  }
  return { status: res.status, body }
}

const KNOWN_ERRORS: readonly VisaPairErrorCode[] = [
  'visa_disabled',
  'owner_not_enrolled',
  'owner_recovery_unsupported',
  'key_already_registered',
  'challenge_unavailable',
  'too_many_pending',
  'rate_limited'
]

/** pairing.md 10.3 -> this flow's codes. */
export function replyError(r: Reply): VisaPairError {
  const err = typeof r.body.error === 'string' ? r.body.error : ''
  const reason = typeof r.body.reason === 'string' ? r.body.reason : ''
  if ((KNOWN_ERRORS as readonly string[]).includes(err)) return new VisaPairError(err as VisaPairErrorCode)
  if (err === 'visa_token') {
    if (reason === 'kid_unknown' || reason === 'kid_unsupported') return new VisaPairError('kid_unknown')
    if (reason === 'auth_stale') return new VisaPairError('auth_stale')
    if (reason === 'time') return new VisaPairError('clock')
    return new VisaPairError('rejected', /^[a-z_]{1,32}$/.test(reason) ? reason : undefined)
  }
  if (err === 'challenge_key_mismatch') return new VisaPairError('challenge_unavailable', err)
  if (r.status === 404) return new VisaPairError('visa_disabled')
  if (r.status === 410) return new VisaPairError('challenge_unavailable')
  if (r.status === 429) return new VisaPairError('rate_limited')
  if (r.status === 401) return new VisaPairError('unauthorized')
  return new VisaPairError('server', String(r.status))
}

/** Visa errors during steps 3-4, as this flow's codes (cancel and the like pass through). */
function visaStepError(e: unknown): unknown {
  if (e instanceof VisaError) {
    if (e.code === 'mfa_required') return new VisaPairError('mfa_required')
    if (e.code === 'not_member' || e.code === 'forbidden') return new VisaPairError('not_member')
  }
  return e
}

const ROLES: readonly VisaRole[] = ['owner', 'staff', 'viewer']

/** Steps 2-6. Deletes both keys on failure. */
export async function redeemVisaPairing(business: Business, prepared: PreparedVisaPairing, deps: VisaPairDeps): Promise<VisaPairResult> {
  const { keys } = deps
  const sign = (data: string) => keys.sign(aliasFor('transport', prepared.backendId), data)
  const now = () => deps.nowSeconds?.() ?? Math.floor(Date.now() / 1000)
  const approvalJwk = prepared.approvalJwk
  try {
    let reply: Reply | null = null
    for (let attempt = 0; attempt < 2; attempt++) {
      const ct = await compactJws(VISA_PAIR_HEADER_B64, challengePayload(business.origin, prepared.jwk, now(), jti(keys)), sign, VISA_PAIR_PAYLOAD_MAX)
      const c = await post(deps, `${business.origin}${VISA_API.challenge}`, ct)
      if (c.status !== 201) throw replyError(c)
      const challenge = typeof c.body.challenge === 'string' ? c.body.challenge : ''
      if (!/^[A-Za-z0-9_-]{43}$/.test(challenge)) throw new VisaPairError('server', 'bad challenge')

      let idToken: string
      let tenant: TenantToken
      try {
        const signed = await deps.visa.signIn({ nonce: registrationNonce(challenge, prepared.jkt), resources: [business.origin] })
        idToken = signed.idToken
        tenant = await deps.visa.tenantToken(business.orgId, business.origin)
        if (tenant.claims.sub !== signed.identity.sub) throw new VisaError('token', 'tenant token for another user')
      } catch (e) {
        throw visaStepError(e)
      }

      const rt = await compactJws(
        VISA_PAIR_HEADER_B64,
        registerPayload(business.origin, { jwk: prepared.jwk, approvalJwk, name: prepared.name, challenge, visaToken: tenant.token }, now(), jti(keys)),
        sign,
        VISA_PAIR_PAYLOAD_MAX
      )
      reply = await post(deps, `${business.origin}${VISA_API.pair}`, rt, { visa_token: tenant.token, id_token: idToken })
      if (reply.status === 201) break
      const err = replyError(reply)
      if (err.code === 'auth_stale' && attempt === 0) continue
      throw err
    }
    const body = (reply as Reply).body
    if (body.backend_origin !== business.origin) throw new VisaPairError('origin_mismatch')
    const deviceId = body.device_id
    if (typeof deviceId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(deviceId)) throw new VisaPairError('server', 'bad device id')
    const role = ROLES.find((r) => r === body.role)
    if (!role) throw new VisaPairError('server', 'bad role')
    const approver: PairApprover | null =
      body.approver === 'ops' || body.approver === 'owner' || body.approver === 'recovery' ? body.approver : null
    if (!approver) throw new VisaPairError('server', 'bad approver')
    const t = now()
    // Cap the window at the connector's longest (30 min) even if the server says more — except a
    // recovery (AC-104), whose promise is 72 h.
    const cap = approver === 'recovery' ? RECOVERY_DELAY_S + 300 : 30 * 60
    const pendingUntil = typeof body.pending_until === 'number' && Number.isFinite(body.pending_until) ? Math.min(body.pending_until, t + cap) : t + (approver === 'recovery' ? cap : 10 * 60)
    const record: BackendRecord = {
      id: prepared.backendId,
      origin: business.origin,
      deviceId,
      label: typeof body.label === 'string' ? body.label : prepared.name,
      name: prepared.name,
      profile: '',
      status: body.status === 'active' ? 'active' : 'pending',
      pairedAt: t,
      fingerprint: prepared.fingerprint,
      securityLevel: prepared.transport.securityLevel,
      approvalKey: true,
      displayName: business.name,
      role,
      approver,
      pendingUntil,
      visaOrg: business.orgId,
      business: business.name
    }
    await deps.store.put(record)
    return { record, role, approver, pendingUntil }
  } catch (error) {
    await discardKeys(keys, prepared.backendId)
    throw error
  }
}
