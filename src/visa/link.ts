/**
 * SR-43, second half: link an ALREADY PAIRED phone to the user's Muchiround Visa account.
 *
 * The pilot path is: pair the phone by QR/CLI (D11 3a), then sign in to Visa on that same phone.
 * Before this flow existed the second step dead-ended: `register/visa` saw an owner seat on a
 * business that HAD an owner device and answered `409 owner_recovery_unsupported`, telling a phone
 * that is already trusted that no phone of hers is left (a recovery case is a *new* phone).
 *
 * The link is not a new pairing and not a request for access: the device is already the tenant's
 * root of trust, so it attests to its own Visa identity with a registration proof signed by the
 * transport key the connector already has. Nothing is created, no key is replaced and the CLI
 * pairing is never revoked.
 *
 *   1. checkMembership(org) exactly as `register` does (403 MFA -> two-step screen first).
 *   2. The public halves of the keys this phone already holds: transport T (signs the proof) and
 *      the Class 3 approval key A (the connector keeps it so this phone can approve later phones).
 *   3. Class 3 BiometricPrompt: A signs a link consent digest (client-side gate; not sent).
 *   4. POST pair/visa/challenge with a challenge-stage JWS signed by T -> challenge c.
 *   5. Visa sign-in (nonce = registrationNonce(c, jkt(T)), resource = the tenant origin) -> ID
 *      token + tenant token.
 *   6. POST pair/visa with a `stage: "link"` JWS signed by T {jwk:T, approval_jwk:A, name, nonce:c,
 *      ath:SHA-256(tenant token)}, body {visa_token, id_token}. No device bearer is needed: the
 *      signing key IS the device.
 *   7. 201 {applied:true, link_role} -> the identity is on this row now (an owner seat needs
 *      nothing else). 201 {applied:false, approver:"owner", pending_until} -> a staff/viewer seat
 *      is a grant from the owner's phone (SR-41), so it waits; the phone keeps working as before.
 *
 * Tokens are memory only: never stored, never logged.
 */
import { readJson, type HttpFetch, type HttpResponse } from '../backends/client'
import type { BackendRecord } from '../backends/store'
import { b64urlEncode, sha256, utf8 } from '../pairing/bytes'
import { aliasFor, InsecureKeyError, isHardwareLevel, type BiometricPromptText, type DeviceKeyBackend } from '../pairing/key-api'
import { compactJws, jwkOf, jwkThumbprint, TOKEN_LIFETIME_S, type PublicJwk } from '../pairing/protocol'
import type { Business, VisaRole } from './businesses'
import type { TenantToken } from './client'
import { VisaError } from './errors'
import {
  VISA_API,
  VISA_PAIR_HEADER_B64,
  VISA_PAIR_PAYLOAD_MAX,
  athOf,
  challengePayload,
  checkBusinessAccess,
  replyError,
  visaPairErrorText,
  type VisaPairClient,
  type VisaPairErrorCode
} from './pair'
import { registrationNonce } from './pkce'

/** `register`'s codes plus the ones only the link step can produce. */
export type VisaLinkErrorCode =
  | VisaPairErrorCode
  | 'unknown_device'
  | 'device_not_active'
  | 'device_already_linked'
  | 'no_key'
  | 'no_approval_key'
  | 'role'

export class VisaLinkError extends Error {
  readonly code: VisaLinkErrorCode
  constructor(code: VisaLinkErrorCode, detail?: string) {
    super(detail ? `${code}: ${detail}` : code)
    this.name = 'VisaLinkError'
    this.code = code
  }
}

/**
 * One sentence, no jargon, no phone call promised. The link-specific codes say what to do on THIS
 * phone; everything else is the register copy verbatim, because it is the same Visa and the same
 * connector answering.
 */
export function visaLinkErrorText(code: VisaLinkErrorCode, business: string): string {
  switch (code) {
    case 'unknown_device':
      return "This phone isn't paired to that business any more. Pair it again first."
    case 'device_not_active':
      return "This phone isn't set up on that business yet. Set it up first, then link it."
    case 'device_already_linked':
      return 'This phone already carries a different Visa account. Remove it from the business and set it up again.'
    case 'no_key':
      return 'The key for this phone is missing. Pair it again.'
    case 'no_approval_key':
      return "This phone has no fingerprint key from its pairing. Pair it again, then link it."
    case 'key_already_registered':
      return "This phone's key is already registered on that business. Remove the old entry, then link it."
    case 'role':
      return `Your account doesn't have a seat in ${business} any more. Ask the owner.`
    default:
      return visaPairErrorText(code, business)
  }
}

export interface VisaLinkDeps {
  keys: DeviceKeyBackend
  fetch: HttpFetch
  visa: VisaPairClient
  nowSeconds?: () => number
}

export interface VisaLinkResult {
  /** The same record, with the Visa identity merged in (nothing else changes). */
  record: BackendRecord
  /** True when the seat is live on this phone now; false while an owner phone must approve. */
  applied: boolean
  role: VisaRole
  approver: 'self' | 'owner'
  /** Unix seconds, only while `applied` is false. */
  pendingUntil?: number
}

/** What the approval key signs before linking (Class 3 gate; same shape as the pairing consent). */
export function visaLinkConsentMessage(business: Business, deviceId: string, jkt: string, role: VisaRole): Uint8Array {
  return sha256(utf8(`hq-visa-link-consent:v1\n${business.origin}\n${business.orgId}\n${deviceId}\n${jkt}\n${role}`))
}

export function linkPayload(
  origin: string,
  p: { jwk: PublicJwk; approvalJwk: PublicJwk; name: string; challenge: string; visaToken: string },
  now: number,
  id: string
): Record<string, unknown> {
  return {
    stage: 'link',
    jwk: p.jwk,
    approval_jwk: p.approvalJwk,
    // Re-sent because the parser requires a name claim; the connector never stores it from a link.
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

async function postJson(deps: VisaLinkDeps, url: string, token: string, json?: Record<string, unknown>): Promise<Reply> {
  let res: HttpResponse
  try {
    res = await deps.fetch(url, {
      method: 'POST',
      headers: json ? { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } : { Authorization: `Bearer ${token}` },
      body: json ? JSON.stringify(json) : undefined
    })
  } catch (error) {
    throw new VisaLinkError('network', error instanceof Error ? error.name : undefined)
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

const KNOWN_LINK_ERRORS: readonly string[] = [
  'visa_disabled',
  'unknown_device',
  'device_not_active',
  'device_already_linked',
  'owner_not_enrolled',
  'owner_recovery_unsupported',
  'key_already_registered',
  'approval_key_reused',
  'challenge_unavailable',
  'too_many_pending',
  'rate_limited',
  'role'
]

/** Connector codes for the link step; the rest reuse the register mapping. */
function linkReplyError(r: Reply): VisaLinkError {
  const err = typeof r.body.error === 'string' ? r.body.error : ''
  if ((KNOWN_LINK_ERRORS as readonly string[]).includes(err)) {
    const code = err === 'approval_key_reused' ? 'key_already_registered' : (err as VisaLinkErrorCode)
    return new VisaLinkError(code)
  }
  const shared = replyError(r)
  return new VisaLinkError(shared.code, shared.message)
}

/** Visa errors during the sign-in steps, as this flow's codes (cancel passes through). */
function visaStepError(e: unknown): unknown {
  if (e instanceof VisaError) {
    if (e.code === 'mfa_required') return new VisaLinkError('mfa_required')
    if (e.code === 'not_member' || e.code === 'forbidden') return new VisaLinkError('not_member')
  }
  return e
}

const ROLES: readonly VisaRole[] = ['owner', 'staff', 'viewer']

/**
 * Attach the signed-in Visa identity to `record` (an ACTIVE, already-paired phone). Throws
 * `VisaLinkError`, `VisaError` (cancel / MFA) or a key error; nothing is deleted on failure,
 * because nothing was created: the pairing stays exactly as it was.
 */
export async function linkVisaIdentity(
  business: Business,
  record: BackendRecord,
  deps: VisaLinkDeps,
  prompt: BiometricPromptText
): Promise<VisaLinkResult> {
  const now = () => deps.nowSeconds?.() ?? Math.floor(Date.now() / 1000)
  await checkBusinessAccess(business, deps.visa)
  const role = business.role
  if (!role) throw new VisaLinkError('not_member')
  if (record.status !== 'active') throw new VisaLinkError('device_not_active')

  const tAlias = aliasFor('transport', record.id)
  const aAlias = aliasFor('approval', record.id)
  const transport = await deps.keys.getPublicKey(tAlias)
  if (!transport) throw new VisaLinkError('no_key')
  if (!isHardwareLevel(transport.securityLevel)) throw new InsecureKeyError()
  const jwk = jwkOf(transport)
  const jkt = jwkThumbprint(jwk)
  const approval = await deps.keys.getPublicKey(aAlias)
  if (!approval || !isHardwareLevel(approval.securityLevel)) throw new VisaLinkError('no_approval_key')
  const approvalJwk = jwkOf(approval)

  // Class 3 consent: the phone says, with a fingerprint, that this identity goes on THIS phone.
  await deps.keys.signWithBiometric(aAlias, b64urlEncode(visaLinkConsentMessage(business, record.deviceId, jkt, role)), prompt)

  const sign = (data: string) => deps.keys.sign(tAlias, data)
  let reply: Reply | null = null
  for (let attempt = 0; attempt < 2; attempt++) {
    const ct = await compactJws(
      VISA_PAIR_HEADER_B64,
      challengePayload(business.origin, jwk, now(), deps.keys.randomBytes(18)),
      sign,
      VISA_PAIR_PAYLOAD_MAX
    )
    const c = await postJson(deps, `${business.origin}${VISA_API.challenge}`, ct)
    if (c.status !== 201) throw linkReplyError(c)
    const challenge = typeof c.body.challenge === 'string' ? c.body.challenge : ''
    if (!/^[A-Za-z0-9_-]{43}$/.test(challenge)) throw new VisaLinkError('server', 'bad challenge')

    let idToken: string
    let tenant: TenantToken
    try {
      const signed = await deps.visa.signIn({ nonce: registrationNonce(challenge, jkt), resources: [business.origin] })
      idToken = signed.idToken
      tenant = await deps.visa.tenantToken(business.orgId, business.origin)
      if (tenant.claims.sub !== signed.identity.sub) throw new VisaError('token', 'tenant token for another user')
    } catch (e) {
      throw visaStepError(e)
    }

    const proof = await compactJws(
      VISA_PAIR_HEADER_B64,
      linkPayload(business.origin, { jwk, approvalJwk, name: record.name, challenge, visaToken: tenant.token }, now(), deps.keys.randomBytes(18)),
      sign,
      VISA_PAIR_PAYLOAD_MAX
    )
    reply = await postJson(deps, `${business.origin}${VISA_API.pair}`, proof, { visa_token: tenant.token, id_token: idToken })
    if (reply.status === 201) break
    const err = linkReplyError(reply)
    if (err.code === 'auth_stale' && attempt === 0) continue // spec Flow 2: re-run sign-in once
    throw err
  }
  const body = (reply as Reply).body
  if (body.backend_origin !== business.origin) throw new VisaLinkError('origin_mismatch')
  if (body.device_id !== record.deviceId) throw new VisaLinkError('server', 'another device answered')
  const linkRole = ROLES.find((r) => r === body.link_role)
  if (!linkRole) throw new VisaLinkError('server', 'bad role')
  const applied = body.applied === true
  if (!applied && body.approver !== 'owner') throw new VisaLinkError('server', 'bad approver')
  const approver: 'self' | 'owner' = applied ? 'self' : 'owner'
  const pendingUntil = applied
    ? undefined
    : typeof body.pending_until === 'number' && Number.isFinite(body.pending_until)
      ? body.pending_until
      : now() + 10 * 60
  const updated: BackendRecord = {
    ...record,
    role: linkRole,
    visaOrg: business.orgId,
    business: business.name,
    displayName: record.displayName ?? business.name,
    approvalKey: true,
    approver: applied ? undefined : 'owner',
    pendingUntil
  }
  return { record: updated, applied, role: linkRole, approver, pendingUntil }
}
