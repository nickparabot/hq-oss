/**
 * The Visa authorize request and its redirect (HQ D11 A-V1; spec AC-86; RFC 6749, 7636, 9207,
 * OIDC Core 3.1.2).
 *
 * URLs are built and parsed by hand: React Native's URL/URLSearchParams support is partial, and
 * the redirect has to be checked exactly (host, path, each parameter once).
 */
import { REDIRECT_PREFIX, SIGN_IN_SCOPES, TENANT_SCOPES, GENERIC_ORG_RESOURCE, type VisaConfig } from './config'
import { VisaError } from './errors'
import { constantTimeEqual } from './pkce'

export interface AuthorizeParams {
  state: string
  nonce: string
  codeChallenge: string
  /** Pre-fills the email on Visa's page (an invitation's email, spec Flow 2 step 2). */
  loginHint?: string
  /**
   * Tenant API resources (`https://<host>` origins) to name in the request, so the later refresh
   * grant may mint tokens for them (A-V2). Adds the tenant scopes. Never the generic org resource.
   */
  resources?: string[]
}

const ORIGIN = /^https:\/\/(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/
const TOKENISH = /^[A-Za-z0-9_-]{43,128}$/

function enc(v: string): string {
  return encodeURIComponent(v)
}

export function formEncode(params: [string, string][]): string {
  return params.map(([k, v]) => `${enc(k)}=${enc(v)}`).join('&')
}

/**
 * Always `prompt=login consent`: login forces a fresh Visa sign-in (and the 2FA step for an
 * enrolled member) even when the browser already has a Visa session from Dura or Doro (SR-38,
 * owner pairing freshness); consent keeps `offline_access` (consent itself is skipped for this
 * first-party app, spike section 1). `response_mode` stays the default (query).
 */
export function buildAuthorizeUrl(cfg: VisaConfig, p: AuthorizeParams): string {
  if (!TOKENISH.test(p.state) || !TOKENISH.test(p.nonce) || !/^[A-Za-z0-9_-]{43}$/.test(p.codeChallenge)) throw new Error('authorize: state, nonce and code_challenge must be base64url tokens')
  const resources = p.resources ?? []
  for (const r of resources) {
    if (r === GENERIC_ORG_RESOURCE || !ORIGIN.test(r)) throw new Error('authorize: a resource must be a tenant origin https://<host>')
  }
  const scopes: string[] = [...SIGN_IN_SCOPES, ...(resources.length ? TENANT_SCOPES : [])]
  const params: [string, string][] = [
    ['client_id', cfg.clientId],
    ['redirect_uri', cfg.redirectUri],
    ['response_type', 'code'],
    ['scope', scopes.join(' ')],
    ['state', p.state],
    ['nonce', p.nonce],
    ['code_challenge', p.codeChallenge],
    ['code_challenge_method', 'S256'],
    ['prompt', 'login consent']
  ]
  for (const r of resources) params.push(['resource', r])
  if (p.loginHint) {
    if (p.loginHint.length > 254 || /[\s<>]/.test(p.loginHint)) throw new Error('authorize: bad login_hint')
    params.push(['login_hint', p.loginHint])
  }
  return `${cfg.authorizationEndpoint}?${formEncode(params)}`
}

/** `https://<host>/app/auth/...` (any query): the App Link the router must leave alone. */
export function isVisaCallbackUrl(path: string, host: string): boolean {
  const m = /^https:\/\/([^/?#]+)(\/[^?#]*)?/.exec(path)
  return !!m && m[1] === host && (m[2] ?? '').startsWith(REDIRECT_PREFIX)
}

/** Query parameters, each exactly once (a duplicate is an attack or a bug: refuse). */
export function parseQuery(query: string): Map<string, string> {
  const out = new Map<string, string>()
  if (!query) return out
  for (const part of query.split('&')) {
    if (!part) continue
    const i = part.indexOf('=')
    const rawK = i < 0 ? part : part.slice(0, i)
    const rawV = i < 0 ? '' : part.slice(i + 1)
    let k: string
    let v: string
    try {
      k = decodeURIComponent(rawK.replace(/\+/g, ' '))
      v = decodeURIComponent(rawV.replace(/\+/g, ' '))
    } catch {
      throw new VisaError('callback', 'bad percent-encoding')
    }
    if (out.has(k)) throw new VisaError('callback', `duplicate parameter ${k}`)
    out.set(k, v)
  }
  return out
}

/**
 * Validates the redirect from Visa and returns the authorization code.
 *  - exactly `https://<redirectHost>/app/auth/callback`, no port, no user info, no fragment;
 *  - `state` equals ours (checked first, also for an error response: an error for someone else's
 *    request is not ours to show);
 *  - `iss` equals the Visa issuer (RFC 9207; Visa advertises it, so it is required);
 *  - `error` maps to cancelled/denied/visa_error.
 */
export function parseCallback(cfg: VisaConfig, url: string, expectedState: string): { code: string } {
  const m = /^https:\/\/([^/?#@:]+)(\/[^?#]*)(?:\?([^#]*))?$/.exec(url)
  if (!m) throw new VisaError('callback', 'not an https URL without port, user info or fragment')
  if (m[1] !== cfg.redirectHost || m[2] !== cfg.redirectPath) throw new VisaError('callback', 'not the HQ redirect')
  const q = parseQuery(m[3] ?? '')
  const state = q.get('state')
  if (!state || !constantTimeEqual(state, expectedState)) throw new VisaError('state_mismatch')
  const error = q.get('error')
  if (error !== undefined) {
    if (error === 'access_denied') throw new VisaError('denied')
    if (error === 'login_required' || error === 'interaction_required') throw new VisaError('cancelled', error)
    throw new VisaError('visa_error', /^[\x20-\x7e]{1,64}$/.test(error) ? error : 'error')
  }
  if (q.get('iss') !== cfg.issuer) throw new VisaError('iss_mismatch')
  const code = q.get('code')
  if (!code || code.length > 2048 || !/^[\x21-\x7e]+$/.test(code)) throw new VisaError('callback', 'missing or malformed code')
  return { code }
}
