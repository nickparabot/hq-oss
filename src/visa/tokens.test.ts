import { TEST_CONFIG as cfg, idToken, jws, tenantToken } from '../testing/visa'
import { VisaError } from './errors'
import { checkTenantToken, decodeJwt, parseTokenSet, roleFromScope, tokenError, validateIdToken, visaRequest, type FetchLike } from './tokens'

const NOW = 1_793_550_000
const check = { nonce: 'n'.repeat(43), nowS: NOW + 2, elapsedS: 60 }
const want = { organizationId: 'org1', resource: 'https://hq-test.ourco.example', nowS: NOW + 2 }

function code(fn: () => unknown): string | undefined {
  try {
    fn()
  } catch (e) {
    return e instanceof VisaError ? e.code : `other:${String(e)}`
  }
  return undefined
}

describe('ID token claim checks (OIDC Core 3.1.3.7)', () => {
  it('accepts a fresh ID token for HQ with our nonce and returns the identity', () => {
    const c = validateIdToken(cfg, idToken(), check)
    expect(c).toMatchObject({ sub: 'u_ayanda', authTime: NOW - 20, name: 'Ayanda', email: 'ayanda@example.com', organizations: ['org1'], organizationRoles: ['org1:hq-owner'] })
  })

  it('accepts aud as a one-element list, and a matching azp', () => {
    expect(validateIdToken(cfg, idToken({ aud: [cfg.clientId], azp: cfg.clientId }), check).sub).toBe('u_ayanda')
  })

  it.each([
    ['alg ES256', idToken({}, { alg: 'ES256' }), 'token'],
    ['alg none', idToken({}, { alg: 'none' }), 'token'],
    ['another issuer', idToken({ iss: 'https://visa.ourco.example/oidc/' }), 'token'],
    ['another client (Dura)', idToken({ aud: 'dura-client' }), 'token'],
    ['extra audience', idToken({ aud: [cfg.clientId, 'other'] }), 'token'],
    ['another azp', idToken({ azp: 'other' }), 'token'],
    ['another nonce', idToken({ nonce: 'm'.repeat(43) }), 'nonce'],
    ['no nonce', idToken({ nonce: undefined }), 'nonce'],
    ['no sub', idToken({ sub: '' }), 'token'],
    ['no auth_time', idToken({ auth_time: undefined }), 'token'],
    ['auth_time from an older session (prompt=login ignored)', idToken({ auth_time: NOW - 3600 }), 'auth_stale'],
    ['expired (phone clock ahead)', idToken({ iat: NOW - 7200, exp: NOW - 3600, auth_time: NOW - 7200 }), 'clock'],
    ['issued in the future (phone clock behind)', idToken({ iat: NOW + 600, exp: NOW + 4200, auth_time: NOW + 590 }), 'clock'],
    ['exp before iat', idToken({ exp: NOW - 1 }), 'token']
  ])('refuses %s', (_n, token, want) => {
    expect(code(() => validateIdToken(cfg, token, check))).toBe(want)
  })

  it('measures freshness on the phone: a slow sign-in is still fresh', () => {
    expect(validateIdToken(cfg, idToken({ auth_time: NOW - 290 }), { ...check, elapsedS: 300 }).authTime).toBe(NOW - 290)
    expect(code(() => validateIdToken(cfg, idToken({ auth_time: NOW - 290 }), { ...check, elapsedS: 60 }))).toBe('auth_stale')
  })

  it('refuses malformed JWS', () => {
    expect(code(() => decodeJwt('a.b'))).toBe('token')
    expect(code(() => decodeJwt('e30.bm90IGpzb24.sig'))).toBe('token')
    expect(code(() => decodeJwt(`${'a'.repeat(9000)}.b.c`))).toBe('token')
  })
})

describe('tenant token pre-check (spec 2.1; spike F-1..F-3)', () => {
  it('accepts the per-tenant resource token and maps scope to role', () => {
    expect(checkTenantToken(cfg, tenantToken(), want)).toEqual({ sub: 'u_ayanda', organizationId: 'org1', role: 'owner', exp: NOW + 300 })
    expect(checkTenantToken(cfg, tenantToken({ scope: 'hq:read hq:chat' }), want).role).toBe('staff')
    expect(checkTenantToken(cfg, tenantToken({ scope: 'hq:read' }), want).role).toBe('viewer')
  })

  it.each([
    ['the generic urn:logto:resource:organizations token (F-2)', tenantToken({ aud: 'urn:logto:resource:organizations' }), 'token'],
    ['no organization_id (F-3)', tenantToken({ organization_id: undefined }), 'token'],
    ['another organization (cross-tenant)', tenantToken({ organization_id: 'org2' }), 'token'],
    ['another origin', tenantToken({ aud: 'https://hq-other.ourco.example' }), 'token'],
    ['another client', tenantToken({ client_id: 'dura' }), 'token'],
    ['another issuer', tenantToken({ iss: 'https://admin.visa.ourco.example/oidc' }), 'token'],
    ['typ JWT', tenantToken({}, { alg: 'ES384', typ: 'JWT' }), 'token'],
    ['no HQ role in scope', tenantToken({ scope: 'openid' }), 'forbidden'],
    ['expired', tenantToken({ iat: NOW - 1000, exp: NOW - 700 }), 'clock']
  ])('refuses %s', (_n, token, wantCode) => {
    expect(code(() => checkTenantToken(cfg, token, want))).toBe(wantCode)
  })

  it('roleFromScope accepts only the three exact sets', () => {
    expect(roleFromScope('hq:approve hq:chat hq:read')).toBe('owner')
    expect(roleFromScope('hq:approve hq:read')).toBeNull()
    expect(roleFromScope('hq:approve hq:chat hq:read admin')).toBeNull()
    expect(roleFromScope('')).toBeNull()
  })
})

describe('token endpoint replies', () => {
  it('parses a token set and refuses malformed ones', () => {
    const ok = { status: 200, json: { access_token: 'at', token_type: 'Bearer', expires_in: 3600, id_token: idToken(), refresh_token: 'r'.repeat(43), scope: 'openid' } }
    expect(parseTokenSet(ok)).toMatchObject({ accessToken: 'at', expiresIn: 3600, refreshToken: 'r'.repeat(43) })
    expect(code(() => parseTokenSet({ ...ok, json: { ...ok.json, token_type: 'DPoP' } }))).toBe('token')
    expect(code(() => parseTokenSet({ ...ok, json: { ...ok.json, expires_in: '3600' } }))).toBe('token')
    expect(code(() => parseTokenSet({ ...ok, json: { ...ok.json, id_token: 'nope' } }))).toBe('token')
    expect(code(() => parseTokenSet({ ...ok, json: { ...ok.json, refresh_token: 'short' } }))).toBe('token')
    expect(code(() => parseTokenSet({ status: 500, json: null }))).toBe('token')
  })

  it('maps Logto errors (spike F-5, V0 live proof on 1.45)', () => {
    expect(tokenError({ status: 403, json: { code: 'oidc.access_denied', message: 'organization requires MFA but user has no MFA configured' } }, 'refresh').code).toBe('mfa_required')
    expect(tokenError({ status: 403, json: { error: 'access_denied', error_description: 'user is not a member of the organization' } }, 'refresh').code).toBe('not_member')
    expect(tokenError({ status: 400, json: { error: 'invalid_grant' } }, 'refresh').code).toBe('session_expired')
    expect(tokenError({ status: 400, json: { error: 'invalid_grant' } }, 'code').code).toBe('token')
    expect(tokenError({ status: 400, json: { error: 'invalid_target' } }, 'refresh').code).toBe('forbidden')
    expect(tokenError({ status: 503, json: null }, 'code').code).toBe('server')
  })

  it('visaRequest: network failure, size cap, non-JSON', async () => {
    const failing: FetchLike = async () => {
      throw new TypeError('Network request failed')
    }
    await expect(visaRequest(failing, cfg.tokenEndpoint, { method: 'POST' })).rejects.toMatchObject({ code: 'network' })
    const huge: FetchLike = async () => ({ status: 200, headers: { get: () => null }, text: async () => 'x'.repeat(70 * 1024) })
    await expect(visaRequest(huge, cfg.tokenEndpoint, { method: 'POST' })).rejects.toMatchObject({ code: 'server' })
    const declared: FetchLike = async () => ({ status: 200, headers: { get: () => String(10 * 1024 * 1024) }, text: async () => '{}' })
    await expect(visaRequest(declared, cfg.tokenEndpoint, { method: 'POST' })).rejects.toMatchObject({ code: 'server' })
    const html: FetchLike = async () => ({ status: 502, headers: { get: () => null }, text: async () => '<html>' })
    await expect(visaRequest(html, cfg.tokenEndpoint, { method: 'POST' })).resolves.toEqual({ status: 502, json: null })
  })

  it('jws helper builds three base64url segments', () => {
    expect(jws({ a: 1 }, { b: 2 }).split('.')).toHaveLength(3)
  })
})
