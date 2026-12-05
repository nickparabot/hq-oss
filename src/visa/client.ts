/**
 * The phone's Muchiround Visa client (HQ D11 A-V1; spec AC-86; Security SR-38, SR-39, SR-50).
 *
 * Native public client: authorization code + PKCE S256, `client_id` only, no secret (Visa's HQ
 * app is Native; Logto returns a secret on create and V0 discarded it). Every sign-in uses
 * `prompt=login`, so it is always a fresh Visa sign-in (with the 2FA step for enrolled members).
 *
 * What is kept where (Anton's ruling, delta SR-50 and 3.3):
 *  - access tokens and the ID token: MEMORY ONLY. Never written to storage, never logged, gone when
 *    the process ends. Tenant tokens (300 s) are returned to the caller and not kept at all.
 *  - the refresh token: sealed in expo-secure-store (Android: encrypted with a Keystore-backed key;
 *    iOS: Keychain, WHEN_UNLOCKED_THIS_DEVICE_ONLY), under one key listed in SECURE_KEYS. It is
 *    bound to the issuer and the HQ client id, rotated on every use (Visa rotates with reuse
 *    detection), never sent to a tenant, and wiped by signOut().
 *
 * Pure: the browser tab, fetch, secure storage, randomness and the clock are injected
 * (src/visa/index.ts wires the real ones), so everything here runs under Jest.
 */
import type { AuthTabResult } from '../platform/auth-tab'
import { buildAuthorizeUrl, formEncode, parseCallback } from './authorize'
import type { VisaConfig } from './config'
import { VisaError } from './errors'
import { createPkce, randomToken, type RandomBytes } from './pkce'
import { checkTenantToken, parseTokenSet, tokenError, validateIdToken, visaRequest, type FetchLike, type IdClaims, type TenantClaims } from './tokens'

export const VISA_REFRESH_KEY = 'hq.visa.refresh.v1'

export interface SecretOptions {
  keychainAccessible?: number
}

export interface SecretStoreLike {
  getItemAsync(key: string, options?: SecretOptions): Promise<string | null>
  setItemAsync(key: string, value: string, options?: SecretOptions): Promise<void>
  deleteItemAsync(key: string, options?: SecretOptions): Promise<void>
}

export interface VisaClientDeps {
  config: VisaConfig | null
  authenticate(url: string, redirectHost: string, redirectPath: string): Promise<AuthTabResult>
  fetch: FetchLike
  secrets: SecretStoreLike
  random: RandomBytes
  /** ms since the epoch. */
  now?: () => number
  secretOptions?: SecretOptions
}

export interface SignInOptions {
  /** The SR-38 registration nonce (pkce.registrationNonce) when pairing; random otherwise. */
  nonce?: string
  loginHint?: string
  /** Tenant origins the refresh token should be able to mint tokens for (A-V2). */
  resources?: string[]
}

export type VisaIdentity = Omit<IdClaims, 'iat' | 'exp'>

export interface SignInResult {
  identity: VisaIdentity
  /** For `/pair/visa` (A-V2). Memory only; do not store or log it. */
  idToken: string
}

export interface TenantToken {
  /** The 300 s tenant token for `/pair/visa`. Memory only; do not store or log it. */
  token: string
  claims: TenantClaims
}

interface StoredRefresh {
  v: 1
  iss: string
  client_id: string
  sub: string
  rt: string
}

interface Memory {
  identity: VisaIdentity
  idToken: string
  accessToken: string
  accessExpMs: number
}

const ORG_ID = /^[A-Za-z0-9_-]{1,64}$/
const ORIGIN = /^https:\/\/(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/

export class VisaClient {
  private readonly deps: VisaClientDeps
  private memory: Memory | null = null
  private signingIn = false
  /** Serialises every use of the refresh token: rotation + reuse detection punish a race. */
  private chain: Promise<unknown> = Promise.resolve()

  constructor(deps: VisaClientDeps) {
    this.deps = deps
  }

  get configured(): boolean {
    return this.deps.config !== null
  }

  private now(): number {
    return (this.deps.now ?? Date.now)()
  }

  private cfg(): VisaConfig {
    if (!this.deps.config) throw new VisaError('not_configured')
    return this.deps.config
  }

  /** The identity of the last sign-in in this process, or null. */
  identity(): VisaIdentity | null {
    return this.memory ? this.memory.identity : null
  }

  /**
   * One Visa sign-in in the browser tab: PKCE, state and nonce are made here and live only in this
   * call's memory. Resolves after the code exchange and every claim check; the refresh token is
   * sealed before it resolves.
   */
  async signIn(opts: SignInOptions = {}): Promise<SignInResult> {
    const cfg = this.cfg()
    if (this.signingIn) throw new VisaError('busy')
    this.signingIn = true
    try {
      const pkce = createPkce(this.deps.random)
      const state = randomToken(this.deps.random, 32)
      const nonce = opts.nonce ?? randomToken(this.deps.random, 32)
      const url = buildAuthorizeUrl(cfg, { state, nonce, codeChallenge: pkce.challenge, loginHint: opts.loginHint, resources: opts.resources })
      const startedMs = this.now()

      let result: AuthTabResult
      try {
        result = await this.deps.authenticate(url, cfg.redirectHost, cfg.redirectPath)
      } catch (e) {
        throw tabError(e)
      }
      if (result.type === 'cancel') throw new VisaError('cancelled')
      if (result.type === 'verification_failed' || result.type === 'verification_timed_out') throw new VisaError('link_unverified', result.type)
      if (result.type !== 'success') throw new VisaError('cancelled', result.type)

      const { code } = parseCallback(cfg, result.url, state)
      const reply = await visaRequest(this.deps.fetch, cfg.tokenEndpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: formEncode([
          ['grant_type', 'authorization_code'],
          ['code', code],
          ['redirect_uri', cfg.redirectUri],
          ['client_id', cfg.clientId],
          ['code_verifier', pkce.verifier]
        ])
      })
      if (reply.status !== 200) throw tokenError(reply, 'code')
      const set = parseTokenSet(reply)
      if (!set.idToken) throw new VisaError('token', 'no id_token')
      if (!set.refreshToken) throw new VisaError('no_refresh_token')
      const nowMs = this.now()
      const claims = validateIdToken(cfg, set.idToken, { nonce, nowS: Math.floor(nowMs / 1000), elapsedS: Math.ceil((nowMs - startedMs) / 1000) })
      const { iat: _iat, exp: _exp, ...identity } = claims
      await this.storeRefresh({ v: 1, iss: cfg.issuer, client_id: cfg.clientId, sub: identity.sub, rt: set.refreshToken })
      this.memory = { identity, idToken: set.idToken, accessToken: set.accessToken, accessExpMs: nowMs + set.expiresIn * 1000 }
      return { identity, idToken: set.idToken }
    } finally {
      this.signingIn = false
    }
  }

  /** True when a sealed refresh token for this issuer and client exists. */
  async hasStoredSession(): Promise<boolean> {
    return (await this.readRefresh()) !== null
  }

  /**
   * A tenant token: refresh grant with `organization_id` + `resource` = the tenant origin (spike
   * F-1). Rotates and re-seals the refresh token. 403 MFA -> mfa_required, not a member ->
   * not_member; a dead refresh token is wiped (session_expired).
   */
  tenantToken(organizationId: string, resource: string): Promise<TenantToken> {
    const run = async (): Promise<TenantToken> => {
      const cfg = this.cfg()
      if (!ORG_ID.test(organizationId)) throw new Error('tenantToken: bad organization id')
      if (!ORIGIN.test(resource)) throw new Error('tenantToken: resource must be a tenant origin https://<host>')
      const stored = await this.readRefresh()
      if (!stored) throw new VisaError('session_expired', 'no refresh token')
      const reply = await visaRequest(this.deps.fetch, cfg.tokenEndpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: formEncode([
          ['grant_type', 'refresh_token'],
          ['refresh_token', stored.rt],
          ['client_id', cfg.clientId],
          ['organization_id', organizationId],
          ['resource', resource]
        ])
      })
      if (reply.status !== 200) {
        const err = tokenError(reply, 'refresh')
        if (err.code === 'session_expired') await this.forget()
        throw err
      }
      const set = parseTokenSet(reply)
      // Rotation: the old token is now spent. Seal the new one before anything else can fail.
      if (set.refreshToken) await this.storeRefresh({ ...stored, rt: set.refreshToken })
      const claims = checkTenantToken(cfg, set.accessToken, { organizationId, resource, nowS: Math.floor(this.now() / 1000) })
      if (claims.sub !== stored.sub) throw new VisaError('token', 'tenant token for another user')
      return { token: set.accessToken, claims }
    }
    const next = this.chain.then(run, run)
    this.chain = next.catch(() => undefined)
    return next
  }

  /**
   * Pre-flight for "Set up this phone" (A-V2): a refresh grant with `organization_id` only (no
   * resource, so it works before the tenant origin was in an authorize request). Visa refuses it
   * with 403 when the org requires MFA and the user has none (spike F-5: both org-token shapes),
   * or when the user is not a member. The org token itself is discarded at once: it is never
   * sent anywhere, never stored. Rotates and re-seals the refresh token like tenantToken().
   */
  checkMembership(organizationId: string): Promise<void> {
    const run = async (): Promise<void> => {
      const cfg = this.cfg()
      if (!ORG_ID.test(organizationId)) throw new Error('checkMembership: bad organization id')
      const stored = await this.readRefresh()
      if (!stored) throw new VisaError('session_expired', 'no refresh token')
      const reply = await visaRequest(this.deps.fetch, cfg.tokenEndpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: formEncode([
          ['grant_type', 'refresh_token'],
          ['refresh_token', stored.rt],
          ['client_id', cfg.clientId],
          ['organization_id', organizationId]
        ])
      })
      if (reply.status !== 200) {
        const err = tokenError(reply, 'refresh')
        if (err.code === 'session_expired') await this.forget()
        throw err
      }
      const set = parseTokenSet(reply)
      if (set.refreshToken) await this.storeRefresh({ ...stored, rt: set.refreshToken })
    }
    const next = this.chain.then(run, run)
    this.chain = next.catch(() => undefined)
    return next
  }

  /**
   * Userinfo with the sign-in's access token (memory only): `organization_data` for the business
   * list (A-V2). The sub must be the signed-in user's.
   */
  async userinfo(): Promise<Record<string, unknown>> {
    const cfg = this.cfg()
    const m = this.memory
    if (!m || m.accessExpMs - 30_000 <= this.now()) throw new VisaError('session_expired', 'no fresh access token')
    const reply = await visaRequest(this.deps.fetch, cfg.userinfoEndpoint, { method: 'GET', headers: { Authorization: `Bearer ${m.accessToken}` } })
    if (reply.status === 401) throw new VisaError('session_expired', 'userinfo 401')
    if (reply.status !== 200 || !reply.json) throw new VisaError(reply.status >= 500 ? 'server' : 'token', `userinfo ${reply.status}`)
    if (reply.json.sub !== m.identity.sub) throw new VisaError('token', 'userinfo for another user')
    return reply.json
  }

  /**
   * "Sign out of Visa": the local wipe happens first and always; revoking the refresh token at
   * Visa is best effort (offline sign-out still leaves nothing on the phone).
   */
  async signOut(): Promise<void> {
    const cfg = this.deps.config
    const stored = await this.readRefresh().catch(() => null)
    await this.forget()
    if (!cfg || !stored) return
    try {
      await visaRequest(this.deps.fetch, cfg.revocationEndpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: formEncode([
          ['token', stored.rt],
          ['token_type_hint', 'refresh_token'],
          ['client_id', cfg.clientId]
        ])
      })
    } catch {
      // Offline: the token still expires (14 days) and is unusable without the phone's storage.
    }
  }

  private async forget(): Promise<void> {
    this.memory = null
    await this.deps.secrets.deleteItemAsync(VISA_REFRESH_KEY, this.deps.secretOptions)
  }

  private async storeRefresh(value: StoredRefresh): Promise<void> {
    await this.deps.secrets.setItemAsync(VISA_REFRESH_KEY, JSON.stringify(value), this.deps.secretOptions)
  }

  /** The sealed refresh token if it is well-formed and for this issuer and client; else wiped. */
  private async readRefresh(): Promise<StoredRefresh | null> {
    const cfg = this.deps.config
    const raw = await this.deps.secrets.getItemAsync(VISA_REFRESH_KEY, this.deps.secretOptions)
    if (!raw) return null
    try {
      const v = JSON.parse(raw) as Partial<StoredRefresh>
      if (cfg && v.v === 1 && v.iss === cfg.issuer && v.client_id === cfg.clientId && typeof v.sub === 'string' && v.sub && typeof v.rt === 'string' && v.rt) {
        return v as StoredRefresh
      }
    } catch {
      // fall through
    }
    await this.deps.secrets.deleteItemAsync(VISA_REFRESH_KEY, this.deps.secretOptions)
    return null
  }
}

/** Native rejections (CodedException codes from modules/hq-auth-tab) as Visa errors. */
function tabError(e: unknown): VisaError {
  const code = (e as { code?: unknown } | null)?.code
  if (code === 'no_browser') return new VisaError('no_browser')
  if (code === 'busy') return new VisaError('busy')
  if (code === 'interrupted') return new VisaError('interrupted')
  if (code === 'not_implemented' || (e instanceof Error && e.name === 'NotImplementedError')) return new VisaError('unsupported')
  return new VisaError('interrupted', typeof code === 'string' && /^[a-z_]{1,32}$/.test(code) ? code : 'tab')
}
