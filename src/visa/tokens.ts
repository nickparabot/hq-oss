/**
 * Visa token endpoint calls and the phone-side checks on what comes back (HQ D11 A-V1).
 *
 * The connector is the verifier that matters (C-V1/C-V2: ES384 signature against its JWKS file,
 * every rule in spec 2.1). The phone receives the ID token straight from Visa's token endpoint over
 * TLS, so per OIDC Core 3.1.3.7 (6) it checks the claims, not the signature: issuer, audience,
 * nonce, times, and that `auth_time` is from THIS sign-in (prompt=login honoured). It also refuses
 * a tenant token the connector would refuse anyway (generic org audience F-2, missing or other
 * organization F-3, other client), so the user gets a clear error before any pairing step.
 */
import { b64urlDecode } from '../pairing/bytes'
import { CLOCK_SKEW_S, GENERIC_ORG_RESOURCE, type VisaConfig } from './config'
import { VisaError } from './errors'
import { constantTimeEqual } from './pkce'

/** Token and userinfo replies are small; refuse anything bigger before parsing it. */
export const MAX_VISA_RESPONSE_BYTES = 64 * 1024
export const VISA_TIMEOUT_MS = 20_000

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{
  status: number
  headers: { get(name: string): string | null }
  text(): Promise<string>
}>

export interface HttpReply {
  status: number
  json: Record<string, unknown> | null
}

const decoder = new TextDecoder()

/** One request to Visa with a timeout and a size cap. Network failures are `network`. */
export async function visaRequest(fetchFn: FetchLike, url: string, init: { method: 'GET' | 'POST'; headers?: Record<string, string>; body?: string }): Promise<HttpReply> {
  const controller = typeof AbortController === 'undefined' ? null : new AbortController()
  const timer = controller ? setTimeout(() => controller.abort(), VISA_TIMEOUT_MS) : null
  let status: number
  let text: string
  try {
    const res = await fetchFn(url, { method: init.method, headers: { Accept: 'application/json', ...(init.headers ?? {}) }, body: init.body, signal: controller?.signal })
    status = res.status
    const declared = Number(res.headers.get('content-length') ?? '0')
    if (declared > MAX_VISA_RESPONSE_BYTES) throw new VisaError('server', 'reply too large')
    text = await res.text()
  } catch (e) {
    if (e instanceof VisaError) throw e
    throw new VisaError('network')
  } finally {
    if (timer) clearTimeout(timer)
  }
  if (text.length > MAX_VISA_RESPONSE_BYTES) throw new VisaError('server', 'reply too large')
  let json: Record<string, unknown> | null = null
  if (text) {
    try {
      const v: unknown = JSON.parse(text)
      json = v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
    } catch {
      json = null
    }
  }
  return { status, json }
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined
}

/**
 * Maps a non-200 token reply. `refresh`: an invalid_grant on the refresh grant means the stored
 * refresh token is gone for good (expired, revoked, or reused after rotation), so it must be wiped.
 */
export function tokenError(reply: HttpReply, kind: 'code' | 'refresh'): VisaError {
  const j = reply.json ?? {}
  const err = str(j.error) ?? str(j.code) ?? ''
  const msg = `${str(j.error_description) ?? ''} ${str(j.message) ?? ''}`
  if (reply.status === 403 || reply.status === 401) {
    if (/mfa/i.test(msg) || /mfa/i.test(err)) return new VisaError('mfa_required')
    if (/not a member/i.test(msg)) return new VisaError('not_member')
  }
  if (err === 'invalid_grant') return new VisaError(kind === 'refresh' ? 'session_expired' : 'token', 'invalid_grant')
  if (reply.status === 403) return new VisaError('forbidden')
  if (reply.status >= 500) return new VisaError('server', String(reply.status))
  // The resource was not named in the authorize request (or is not an API resource of Visa).
  if (err === 'invalid_target') return new VisaError('forbidden', 'invalid_target')
  return new VisaError('token', /^[a-z_.]{1,64}$/.test(err) ? err : String(reply.status))
}

export interface TokenSet {
  accessToken: string
  expiresIn: number
  idToken?: string
  refreshToken?: string
  scope: string
}

const JWT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/

/** The fields HQ uses from a 200 token reply. */
export function parseTokenSet(reply: HttpReply): TokenSet {
  const j = reply.json
  if (reply.status !== 200 || !j) throw new VisaError('token', 'unexpected token reply')
  const accessToken = str(j.access_token)
  const tokenType = str(j.token_type)
  const expiresIn = j.expires_in
  if (!accessToken || accessToken.length > 8192 || !tokenType || tokenType.toLowerCase() !== 'bearer' || typeof expiresIn !== 'number' || !(expiresIn > 0)) {
    throw new VisaError('token', 'malformed token reply')
  }
  const idToken = str(j.id_token)
  if (idToken !== undefined && (idToken.length > 8192 || !JWT.test(idToken))) throw new VisaError('token', 'malformed id_token')
  const refreshToken = str(j.refresh_token)
  if (refreshToken !== undefined && (refreshToken.length < 16 || refreshToken.length > 4096 || !/^[\x21-\x7e]+$/.test(refreshToken))) throw new VisaError('token', 'malformed refresh_token')
  return { accessToken, expiresIn, idToken, refreshToken, scope: str(j.scope) ?? '' }
}

export interface DecodedJwt {
  header: Record<string, unknown>
  payload: Record<string, unknown>
}

/** Splits and JSON-decodes a compact JWS. Does NOT verify the signature (see the file comment). */
export function decodeJwt(token: string): DecodedJwt {
  if (typeof token !== 'string' || token.length > 8192 || !JWT.test(token)) throw new VisaError('token', 'not a compact JWS')
  const [h, p] = token.split('.')
  try {
    const header: unknown = JSON.parse(decoder.decode(b64urlDecode(h)))
    const payload: unknown = JSON.parse(decoder.decode(b64urlDecode(p)))
    if (!header || typeof header !== 'object' || Array.isArray(header) || !payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('shape')
    return { header: header as Record<string, unknown>, payload: payload as Record<string, unknown> }
  } catch {
    throw new VisaError('token', 'undecodable JWS')
  }
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

function stringList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.length <= 256).slice(0, 200) : []
}

/** Times on a token Visa just minted: outside the skew means the PHONE clock is wrong. */
function checkFreshTimes(iat: number | undefined, exp: number | undefined, nowS: number): void {
  if (iat === undefined || exp === undefined || exp <= iat) throw new VisaError('token', 'missing iat/exp')
  if (Math.abs(iat - nowS) > CLOCK_SKEW_S) throw new VisaError('clock')
  if (exp <= nowS - CLOCK_SKEW_S) throw new VisaError('clock')
}

export interface IdClaims {
  sub: string
  authTime: number
  iat: number
  exp: number
  name?: string
  email?: string
  username?: string
  /** Organization ids (`organizations`). */
  organizations: string[]
  /** `<org id>:<role name>` (`organization_roles`). */
  organizationRoles: string[]
}

export interface IdTokenCheck {
  nonce: string
  /** Phone time (s) when the token reply arrived. */
  nowS: number
  /** Phone seconds between opening the sign-in and the token reply. */
  elapsedS: number
}

/**
 * OIDC Core 3.1.3.7 claim checks on an ID token from the token endpoint. `auth_time` must be from
 * this sign-in: no earlier than the token's `iat` minus the time the sign-in took (measured on the
 * phone, so a wrong phone clock does not matter) minus the skew. An older `auth_time` means Visa
 * reused a session instead of honouring prompt=login (`auth_stale`).
 */
export function validateIdToken(cfg: VisaConfig, token: string, check: IdTokenCheck): IdClaims {
  const { header, payload: c } = decodeJwt(token)
  if (header.alg !== 'ES384') throw new VisaError('token', 'ID token alg is not ES384')
  if (c.iss !== cfg.issuer) throw new VisaError('token', 'ID token issuer')
  const aud = c.aud
  const audOk = aud === cfg.clientId || (Array.isArray(aud) && aud.length === 1 && aud[0] === cfg.clientId)
  if (!audOk) throw new VisaError('token', 'ID token audience')
  if (c.azp !== undefined && c.azp !== cfg.clientId) throw new VisaError('token', 'ID token azp')
  const nonce = str(c.nonce)
  if (!nonce || !constantTimeEqual(nonce, check.nonce)) throw new VisaError('nonce')
  const sub = str(c.sub)
  if (!sub || sub.length > 255) throw new VisaError('token', 'ID token sub')
  const iat = num(c.iat)
  const exp = num(c.exp)
  checkFreshTimes(iat, exp, check.nowS)
  const authTime = num(c.auth_time)
  if (authTime === undefined) throw new VisaError('token', 'ID token has no auth_time')
  if (authTime > (iat as number) + CLOCK_SKEW_S) throw new VisaError('token', 'auth_time after iat')
  if (authTime < (iat as number) - Math.max(0, check.elapsedS) - CLOCK_SKEW_S) throw new VisaError('auth_stale')
  const out: IdClaims = {
    sub,
    authTime,
    iat: iat as number,
    exp: exp as number,
    organizations: stringList(c.organizations),
    organizationRoles: stringList(c.organization_roles)
  }
  const name = str(c.name)
  const email = str(c.email)
  const username = str(c.username)
  if (name && name.length <= 128) out.name = name
  if (email && email.length <= 254) out.email = email
  if (username && username.length <= 128) out.username = username
  return out
}

export type HqRole = 'owner' | 'staff' | 'viewer'

/** Role from a tenant token's scope (spec 2.1; connector pairing.md 10.4). Anything else: null. */
export function roleFromScope(scope: string): HqRole | null {
  const s = [...new Set(scope.split(' ').filter(Boolean))].sort().join(' ')
  if (s === 'hq:approve hq:chat hq:read') return 'owner'
  if (s === 'hq:chat hq:read') return 'staff'
  if (s === 'hq:read') return 'viewer'
  return null
}

export interface TenantClaims {
  sub: string
  organizationId: string
  role: HqRole
  exp: number
}

/**
 * Phone-side pre-check of a tenant token (refresh grant + organization_id + resource). The
 * connector repeats every check with the signature (C-V1); this one only stops a token the
 * connector would refuse from going any further.
 */
export function checkTenantToken(cfg: VisaConfig, token: string, want: { organizationId: string; resource: string; nowS: number }): TenantClaims {
  const { header, payload: c } = decodeJwt(token)
  if (header.alg !== 'ES384' || header.typ !== 'at+jwt') throw new VisaError('token', 'tenant token header')
  if (c.iss !== cfg.issuer) throw new VisaError('token', 'tenant token issuer')
  if (c.aud === GENERIC_ORG_RESOURCE) throw new VisaError('token', 'generic organization token (F-2)')
  if (c.aud !== want.resource) throw new VisaError('token', 'tenant token audience')
  if (c.organization_id !== want.organizationId) throw new VisaError('token', 'tenant token organization (F-3)')
  if (c.client_id !== cfg.clientId) throw new VisaError('token', 'tenant token client')
  const sub = str(c.sub)
  if (!sub) throw new VisaError('token', 'tenant token sub')
  const exp = num(c.exp)
  checkFreshTimes(num(c.iat), exp, want.nowS)
  const role = roleFromScope(str(c.scope) ?? '')
  if (!role) throw new VisaError('forbidden', 'no HQ role in scope')
  return { sub, organizationId: want.organizationId, role, exp: exp as number }
}
