import { buildAuthorizeUrl, isVisaCallbackUrl, parseCallback, parseQuery } from './authorize'
import { GENERIC_ORG_RESOURCE, visaConfig } from './config'
import { VisaError } from './errors'
import { TEST_CONFIG as cfg } from '../testing/visa'

const T = (c: string) => c.repeat(43)
const base = { state: T('s'), nonce: T('n'), codeChallenge: T('c') }

function query(url: string): Map<string, string> {
  return parseQuery(url.split('?')[1])
}

function code(fn: () => unknown): string | undefined {
  try {
    fn()
  } catch (e) {
    return e instanceof VisaError ? e.code : `other:${String(e)}`
  }
  return undefined
}

describe('visaConfig', () => {
  it('pins Visa 1.45 endpoints and the HQ Native app (V0)', () => {
    expect(cfg).toEqual({
      issuer: 'https://visa.ourco.example/oidc',
      clientId: 'azbxvr3ljg4j2q602hxva',
      authorizationEndpoint: 'https://visa.ourco.example/oidc/auth',
      tokenEndpoint: 'https://visa.ourco.example/oidc/token',
      userinfoEndpoint: 'https://visa.ourco.example/oidc/me',
      revocationEndpoint: 'https://visa.ourco.example/oidc/token/revocation',
      redirectHost: 'hq.ourco.example',
      redirectPath: '/app/auth/callback',
      redirectUri: 'https://hq.ourco.example/app/auth/callback'
    })
  })
  it('is null without a valid App Link host', () => {
    expect(visaConfig(undefined)).toBeNull()
    expect(visaConfig('')).toBeNull()
    expect(visaConfig('HQ.example.com')).toBeNull()
    expect(visaConfig('hq.example.com/x')).toBeNull()
  })
})

describe('authorize request', () => {
  it('is auth code + PKCE S256 for the HQ public client, prompt=login, no secret', () => {
    const url = buildAuthorizeUrl(cfg, base)
    expect(url.startsWith('https://visa.ourco.example/oidc/auth?')).toBe(true)
    const q = query(url)
    expect(Object.fromEntries(q)).toEqual({
      client_id: 'azbxvr3ljg4j2q602hxva',
      redirect_uri: 'https://hq.ourco.example/app/auth/callback',
      response_type: 'code',
      scope: 'openid offline_access profile email urn:logto:scope:organizations urn:logto:scope:organization_roles',
      state: base.state,
      nonce: base.nonce,
      code_challenge: base.codeChallenge,
      code_challenge_method: 'S256',
      prompt: 'login consent'
    })
    expect(url).not.toMatch(/client_secret|response_mode|resource=/)
  })

  it('names tenant resources (and their scopes) only as https origins, never the generic org resource (F-2)', () => {
    const url = buildAuthorizeUrl(cfg, { ...base, resources: ['https://hq-test.ourco.example'], loginHint: 'a+b@example.com' })
    const q = query(url)
    expect(q.get('resource')).toBe('https://hq-test.ourco.example')
    expect(q.get('scope')).toMatch(/ hq:approve hq:chat hq:read$/)
    expect(q.get('login_hint')).toBe('a+b@example.com')
    expect(() => buildAuthorizeUrl(cfg, { ...base, resources: [GENERIC_ORG_RESOURCE] })).toThrow()
    expect(() => buildAuthorizeUrl(cfg, { ...base, resources: ['http://hq-test.ourco.example'] })).toThrow()
    expect(() => buildAuthorizeUrl(cfg, { ...base, resources: ['https://hq-test.ourco.example/'] })).toThrow()
  })

  it('refuses weak state, nonce or challenge', () => {
    expect(() => buildAuthorizeUrl(cfg, { ...base, state: 'x' })).toThrow()
    expect(() => buildAuthorizeUrl(cfg, { ...base, nonce: 'n'.repeat(20) })).toThrow()
    expect(() => buildAuthorizeUrl(cfg, { ...base, codeChallenge: 'c'.repeat(44) })).toThrow()
  })
})

describe('redirect (callback) checks', () => {
  const iss = encodeURIComponent(cfg.issuer)
  const good = `https://hq.ourco.example/app/auth/callback?code=abc123&state=${base.state}&iss=${iss}`

  it('returns the code for our redirect, our state and Visa as issuer (RFC 9207)', () => {
    expect(parseCallback(cfg, good, base.state)).toEqual({ code: 'abc123' })
  })

  it.each([
    ['another state', good.replace(base.state, T('x')), 'state_mismatch'],
    ['no state', good.replace(`&state=${base.state}`, ''), 'state_mismatch'],
    ['no iss', good.replace(`&iss=${iss}`, ''), 'iss_mismatch'],
    ['another issuer', good.replace(iss, encodeURIComponent('https://admin.visa.ourco.example/oidc')), 'iss_mismatch'],
    ['duplicate code', `${good}&code=evil`, 'callback'],
    ['duplicate state', `${good}&state=${base.state}`, 'callback'],
    ['another host', good.replace('hq.ourco.example', 'evil.example.com'), 'callback'],
    ['a port', good.replace('hq.ourco.example', 'hq.ourco.example:8443'), 'callback'],
    ['user info', good.replace('https://', 'https://x@'), 'callback'],
    ['another path', good.replace('/app/auth/callback', '/app/auth/other'), 'callback'],
    ['a fragment', `${good}#x`, 'callback'],
    ['http', good.replace('https://', 'http://'), 'callback'],
    ['no code', good.replace('code=abc123&', ''), 'callback'],
    ['bad encoding', `${good}&x=%E0%A4%A`, 'callback']
  ])('refuses %s', (_name, url, want) => {
    expect(code(() => parseCallback(cfg, url, base.state))).toBe(want)
  })

  it('maps Visa errors only for our state', () => {
    const err = (e: string, s = base.state) => `https://hq.ourco.example/app/auth/callback?error=${e}&state=${s}&iss=${iss}`
    expect(code(() => parseCallback(cfg, err('access_denied'), base.state))).toBe('denied')
    expect(code(() => parseCallback(cfg, err('login_required'), base.state))).toBe('cancelled')
    expect(code(() => parseCallback(cfg, err('server_error'), base.state))).toBe('visa_error')
    expect(code(() => parseCallback(cfg, err('access_denied', T('x')), base.state))).toBe('state_mismatch')
  })

  it('isVisaCallbackUrl matches only https://<host>/app/auth/...', () => {
    expect(isVisaCallbackUrl(good, 'hq.ourco.example')).toBe(true)
    expect(isVisaCallbackUrl('https://hq.ourco.example/app/auth/', 'hq.ourco.example')).toBe(true)
    expect(isVisaCallbackUrl(good, 'hq.ourhost.example')).toBe(false)
    expect(isVisaCallbackUrl('https://hq.ourco.example/app/e/a/b', 'hq.ourco.example')).toBe(false)
    expect(isVisaCallbackUrl('/app/auth/callback', 'hq.ourco.example')).toBe(false)
  })
})
