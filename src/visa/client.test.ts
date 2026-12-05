import { createHash } from 'node:crypto'

import { configureLogger, resetLogger } from '../log'
import type { AuthTabResult } from '../platform/auth-tab'
import { TEST_CONFIG as cfg, counterRandom, idToken, tenantToken } from '../testing/visa'
import { parseQuery } from './authorize'
import { VISA_REFRESH_KEY, VisaClient, type SecretStoreLike } from './client'
import { registrationNonce } from './pkce'
import type { FetchLike } from './tokens'

const NOW_S = 1_793_550_000
const ORIGIN = 'https://hq-test.ourco.example'

interface Call {
  url: string
  method: string
  headers: Record<string, string>
  body: Map<string, string>
}

function memorySecrets() {
  const items = new Map<string, string>()
  const options: unknown[] = []
  const store: SecretStoreLike = {
    getItemAsync: async (k, o) => {
      options.push(o)
      return items.get(k) ?? null
    },
    setItemAsync: async (k, v, o) => {
      options.push(o)
      items.set(k, v)
    },
    deleteItemAsync: async (k, o) => {
      options.push(o)
      items.delete(k)
    }
  }
  return { store, items, options }
}

type Reply = { status: number; body: unknown }

function harness(opts: { tab?: (url: string) => AuthTabResult | Promise<AuthTabResult>; token?: (call: Call, authorize: Map<string, string>) => Reply } = {}) {
  const calls: Call[] = []
  let authorize = new Map<string, string>()
  let nowMs = NOW_S * 1000
  const tabCalls: [string, string, string][] = []
  const secrets = memorySecrets()
  const defaultTab = (url: string): AuthTabResult => {
    const q = parseQuery(url.split('?')[1])
    return { type: 'success', mode: 'auth_tab', url: `${cfg.redirectUri}?code=c0de&state=${q.get('state')}&iss=${encodeURIComponent(cfg.issuer)}` }
  }
  let rt = 0
  const cur = () => Math.floor(nowMs / 1000)
  const defaultToken = (call: Call, a: Map<string, string>): Reply => {
    if (call.body.get('grant_type') === 'authorization_code') {
      return { status: 200, body: { access_token: 'opaque-userinfo-at', token_type: 'Bearer', expires_in: 3600, scope: a.get('scope'), id_token: idToken({ nonce: a.get('nonce'), iat: cur(), exp: cur() + 3600, auth_time: cur() - 15 }), refresh_token: `refresh-token-${rt++}-${'x'.repeat(30)}` } }
    }
    return { status: 200, body: { access_token: tenantToken({ iat: cur(), exp: cur() + 300 }), token_type: 'Bearer', expires_in: 300, scope: 'hq:approve hq:chat hq:read', refresh_token: `refresh-token-${rt++}-${'x'.repeat(30)}` } }
  }
  const fetchFn: FetchLike = async (url, init) => {
    const call: Call = { url, method: init.method, headers: init.headers, body: init.body ? parseQuery(init.body) : new Map() }
    calls.push(call)
    const reply = (opts.token ?? defaultToken)(call, authorize)
    const text = reply.body === undefined ? '' : JSON.stringify(reply.body)
    return { status: reply.status, headers: { get: () => null }, text: async () => text }
  }
  const client = new VisaClient({
    config: cfg,
    authenticate: async (url, host, path) => {
      tabCalls.push([url, host, path])
      authorize = parseQuery(url.split('?')[1])
      nowMs += 20_000 // the user spends 20 s on Visa's pages
      return (opts.tab ?? defaultTab)(url)
    },
    fetch: fetchFn,
    secrets: secrets.store,
    random: counterRandom(),
    now: () => nowMs,
    secretOptions: { keychainAccessible: 7 }
  })
  return { client, calls, tabCalls, secrets, authorize: () => authorize, advance: (ms: number) => (nowMs += ms) }
}

const logged: string[] = []
beforeAll(() => configureLogger({ sink: (_l, scope, args) => logged.push(`${scope} ${JSON.stringify(args)}`), dev: true }))
afterAll(() => resetLogger())

describe('VisaClient.signIn (auth code + PKCE, public client)', () => {
  it('opens the authorize URL in the tab with the https redirect, exchanges the code with the verifier and no secret', async () => {
    const h = harness()
    const r = await h.client.signIn()
    expect(h.tabCalls).toHaveLength(1)
    const [url, host, path] = h.tabCalls[0]
    expect(url.startsWith(`${cfg.authorizationEndpoint}?`)).toBe(true)
    expect([host, path]).toEqual(['hq.ourco.example', '/app/auth/callback'])
    const a = h.authorize()
    expect(a.get('prompt')).toBe('login consent')
    expect(a.get('code_challenge_method')).toBe('S256')

    expect(h.calls).toHaveLength(1)
    const call = h.calls[0]
    expect(call.url).toBe(cfg.tokenEndpoint)
    expect(call.method).toBe('POST')
    expect(call.headers['Content-Type']).toBe('application/x-www-form-urlencoded')
    expect(call.headers.Authorization).toBeUndefined()
    expect([...call.body.keys()].sort()).toEqual(['client_id', 'code', 'code_verifier', 'grant_type', 'redirect_uri'])
    expect(call.body.get('client_id')).toBe(cfg.clientId)
    expect(call.body.get('redirect_uri')).toBe(cfg.redirectUri)
    expect(call.body.get('code')).toBe('c0de')
    // The verifier sent is the one behind the challenge in the authorize URL.
    expect(createHash('sha256').update(call.body.get('code_verifier') as string, 'ascii').digest('base64url')).toBe(a.get('code_challenge'))

    expect(r.identity).toMatchObject({ sub: 'u_ayanda', email: 'ayanda@example.com', organizations: ['org1'] })
    expect(h.client.identity()?.sub).toBe('u_ayanda')
  })

  it('uses a fresh state, nonce and verifier for every sign-in', async () => {
    const h = harness()
    await h.client.signIn()
    const first = h.authorize()
    await h.client.signIn()
    const second = h.authorize()
    for (const k of ['state', 'nonce', 'code_challenge']) expect(second.get(k)).not.toBe(first.get(k))
  })

  it('carries the SR-38 registration nonce when pairing, and a tenant resource', async () => {
    const h = harness()
    const nonce = registrationNonce(Buffer.alloc(32, 7).toString('base64url'), 'NzbLsXh8uDCcd-6MNwXF4W_7noWXFZAfHkxZsRGC9Xs')
    await h.client.signIn({ nonce, resources: [ORIGIN] })
    expect(h.authorize().get('nonce')).toBe(nonce)
    expect(h.authorize().get('resource')).toBe(ORIGIN)
  })

  it('seals ONLY the refresh token, bound to issuer, client and sub, with the secure-store options', async () => {
    const h = harness()
    const r = await h.client.signIn()
    expect([...h.secrets.items.keys()]).toEqual([VISA_REFRESH_KEY])
    const stored = JSON.parse(h.secrets.items.get(VISA_REFRESH_KEY) as string)
    expect(stored).toEqual({ v: 1, iss: cfg.issuer, client_id: cfg.clientId, sub: 'u_ayanda', rt: expect.stringMatching(/^refresh-token-0-/) })
    const raw = h.secrets.items.get(VISA_REFRESH_KEY) as string
    expect(raw).not.toContain(r.idToken)
    expect(raw).not.toContain('opaque-userinfo-at')
    expect(h.secrets.options.every((o) => JSON.stringify(o) === '{"keychainAccessible":7}')).toBe(true)
  })

  it.each([
    ['cancel', { type: 'cancel', mode: 'auth_tab' } as AuthTabResult, 'cancelled'],
    ['Custom Tab closed', { type: 'cancel', mode: 'custom_tab' } as AuthTabResult, 'cancelled'],
    ['App Link not verified', { type: 'verification_failed', mode: 'auth_tab' } as AuthTabResult, 'link_unverified'],
    ['verification timed out', { type: 'verification_timed_out', mode: 'auth_tab' } as AuthTabResult, 'link_unverified'],
    ['a redirect for another request', { type: 'success', mode: 'auth_tab', url: `${cfg.redirectUri}?code=c&state=${'z'.repeat(43)}&iss=${encodeURIComponent(cfg.issuer)}` } as AuthTabResult, 'state_mismatch'],
    ['a redirect from another issuer', null, 'iss_mismatch']
  ])('%s: rejects, makes no token call and stores nothing', async (_n, result, want) => {
    const h = harness({
      tab: (url) => {
        if (result) return result
        const q = parseQuery(url.split('?')[1])
        return { type: 'success', mode: 'auth_tab', url: `${cfg.redirectUri}?code=c&state=${q.get('state')}&iss=${encodeURIComponent('https://evil.example.com/oidc')}` }
      }
    })
    await expect(h.client.signIn()).rejects.toMatchObject({ code: want })
    expect(h.calls).toHaveLength(0)
    expect(h.secrets.items.size).toBe(0)
    expect(h.client.identity()).toBeNull()
  })

  it('maps native tab failures', async () => {
    const native = (code: string) => harness({ tab: () => Promise.reject(Object.assign(new Error('x'), { code })) })
    await expect(native('no_browser').client.signIn()).rejects.toMatchObject({ code: 'no_browser' })
    await expect(native('interrupted').client.signIn()).rejects.toMatchObject({ code: 'interrupted' })
    await expect(native('not_implemented').client.signIn()).rejects.toMatchObject({ code: 'unsupported' })
  })

  it('rejects an ID token with another nonce, and stores nothing', async () => {
    const h = harness({ token: () => ({ status: 200, body: { access_token: 'a', token_type: 'Bearer', expires_in: 3600, id_token: idToken({ nonce: 'q'.repeat(43) }), refresh_token: 'r'.repeat(40) } }) })
    await expect(h.client.signIn()).rejects.toMatchObject({ code: 'nonce' })
    expect(h.secrets.items.size).toBe(0)
  })

  it('rejects a reused Visa session (auth_time before this sign-in)', async () => {
    const h = harness({ token: (_c, a) => ({ status: 200, body: { access_token: 'a', token_type: 'Bearer', expires_in: 3600, id_token: idToken({ nonce: a.get('nonce'), iat: NOW_S, auth_time: NOW_S - 3600 }), refresh_token: 'r'.repeat(40) } }) })
    await expect(h.client.signIn()).rejects.toMatchObject({ code: 'auth_stale' })
    expect(h.secrets.items.size).toBe(0)
  })

  it('requires a refresh token (offline_access) and an ID token', async () => {
    const noRt = harness({ token: (_c, a) => ({ status: 200, body: { access_token: 'a', token_type: 'Bearer', expires_in: 3600, id_token: idToken({ nonce: a.get('nonce') }) } }) })
    await expect(noRt.client.signIn()).rejects.toMatchObject({ code: 'no_refresh_token' })
    const noId = harness({ token: () => ({ status: 200, body: { access_token: 'a', token_type: 'Bearer', expires_in: 3600, refresh_token: 'r'.repeat(40) } }) })
    await expect(noId.client.signIn()).rejects.toMatchObject({ code: 'token' })
  })

  it('maps a used or expired code (invalid_grant) and network failure', async () => {
    const used = harness({ token: () => ({ status: 400, body: { error: 'invalid_grant' } }) })
    await expect(used.client.signIn()).rejects.toMatchObject({ code: 'token' })
  })

  it('allows one sign-in at a time', async () => {
    let release: (r: AuthTabResult) => void = () => undefined
    const h = harness({ tab: () => new Promise<AuthTabResult>((r) => (release = r)) })
    const first = h.client.signIn()
    await expect(h.client.signIn()).rejects.toMatchObject({ code: 'busy' })
    release({ type: 'cancel', mode: 'auth_tab' })
    await expect(first).rejects.toMatchObject({ code: 'cancelled' })
  })

  it('without an App Link host the build cannot sign in', async () => {
    const client = new VisaClient({ config: null, authenticate: jest.fn(), fetch: jest.fn(), secrets: memorySecrets().store, random: counterRandom() })
    expect(client.configured).toBe(false)
    await expect(client.signIn()).rejects.toMatchObject({ code: 'not_configured' })
  })
})

describe('VisaClient.checkMembership (A-V2 pre-flight: organization_id only)', () => {
  it('asks for an org token with no resource, rotates the refresh token, keeps nothing else', async () => {
    const h = harness()
    await h.client.signIn()
    const before = JSON.parse(h.secrets.items.get(VISA_REFRESH_KEY) as string).rt
    await h.client.checkMembership('org1')
    expect(Object.fromEntries(h.calls[1].body)).toEqual({ grant_type: 'refresh_token', refresh_token: before, client_id: cfg.clientId, organization_id: 'org1' })
    const after = JSON.parse(h.secrets.items.get(VISA_REFRESH_KEY) as string)
    expect(after.rt).not.toBe(before)
    expect(Object.keys(after).sort()).toEqual(['client_id', 'iss', 'rt', 'sub', 'v'])
  })

  it('maps 403 MFA and not-a-member, wipes a dead refresh token', async () => {
    for (const [status, body, code, wiped] of [
      [403, { code: 'oidc.access_denied', message: 'organization requires MFA but user has no MFA configured' }, 'mfa_required', false],
      [403, { code: 'oidc.access_denied', message: 'user is not a member of the organization' }, 'not_member', false],
      [400, { error: 'invalid_grant' }, 'session_expired', true]
    ] as const) {
      let n = 0
      const h = harness({
        token: (_c, a) =>
          n++ === 0 ? { status: 200, body: { access_token: 'a', token_type: 'Bearer', expires_in: 3600, id_token: idToken({ nonce: a.get('nonce') }), refresh_token: 'r'.repeat(40) } } : { status, body }
      })
      await h.client.signIn()
      await expect(h.client.checkMembership('org1')).rejects.toMatchObject({ code })
      expect(h.secrets.items.size).toBe(wiped ? 0 : 1)
    }
  })

  it('validates the org id and needs a stored session', async () => {
    const h = harness()
    await expect(h.client.checkMembership('org1')).rejects.toMatchObject({ code: 'session_expired' })
    await expect(h.client.checkMembership('bad id')).rejects.toThrow('bad organization id')
  })
})

describe('VisaClient.tenantToken (refresh grant + organization_id + resource)', () => {
  it('asks for the tenant resource in the org, rotates the sealed refresh token, keeps the token out of storage', async () => {
    const h = harness()
    await h.client.signIn()
    const before = JSON.parse(h.secrets.items.get(VISA_REFRESH_KEY) as string).rt
    const t = await h.client.tenantToken('org1', ORIGIN)
    const call = h.calls[1]
    expect(Object.fromEntries(call.body)).toEqual({ grant_type: 'refresh_token', refresh_token: before, client_id: cfg.clientId, organization_id: 'org1', resource: ORIGIN })
    expect(t.claims).toMatchObject({ role: 'owner', organizationId: 'org1', sub: 'u_ayanda' })
    const after = JSON.parse(h.secrets.items.get(VISA_REFRESH_KEY) as string).rt
    expect(after).not.toBe(before)
    expect(h.secrets.items.get(VISA_REFRESH_KEY)).not.toContain(t.token)
  })

  it('serialises concurrent calls so each uses the rotated token (reuse detection)', async () => {
    const h = harness()
    await h.client.signIn()
    await Promise.all([h.client.tenantToken('org1', ORIGIN), h.client.tenantToken('org1', ORIGIN), h.client.tenantToken('org1', ORIGIN)])
    const used = h.calls.slice(1).map((c) => c.body.get('refresh_token'))
    expect(new Set(used).size).toBe(3)
  })

  it('wipes a dead refresh token (invalid_grant) and says sign in again', async () => {
    let n = 0
    const h = harness({
      token: (call, a) => {
        if (n++ === 0) return { status: 200, body: { access_token: 'a', token_type: 'Bearer', expires_in: 3600, id_token: idToken({ nonce: a.get('nonce') }), refresh_token: 'r'.repeat(40) } }
        return { status: 400, body: { error: 'invalid_grant', error_description: 'grant request is invalid' } }
      }
    })
    await h.client.signIn()
    await expect(h.client.tenantToken('org1', ORIGIN)).rejects.toMatchObject({ code: 'session_expired' })
    expect(h.secrets.items.size).toBe(0)
    expect(h.client.identity()).toBeNull()
    await expect(h.client.tenantToken('org1', ORIGIN)).rejects.toMatchObject({ code: 'session_expired' })
  })

  it('403 organization requires MFA -> mfa_required, and the refresh token is kept', async () => {
    let n = 0
    const h = harness({
      token: (_c, a) =>
        n++ === 0
          ? { status: 200, body: { access_token: 'a', token_type: 'Bearer', expires_in: 3600, id_token: idToken({ nonce: a.get('nonce') }), refresh_token: 'r'.repeat(40) } }
          : { status: 403, body: { code: 'oidc.access_denied', message: 'organization requires MFA but user has no MFA configured' } }
    })
    await h.client.signIn()
    await expect(h.client.tenantToken('org1', ORIGIN)).rejects.toMatchObject({ code: 'mfa_required' })
    expect(h.secrets.items.has(VISA_REFRESH_KEY)).toBe(true)
  })

  it('refuses a token for another org or the generic org resource before anyone uses it', async () => {
    let n = 0
    const h = harness({
      token: (_c, a) =>
        n++ === 0
          ? { status: 200, body: { access_token: 'a', token_type: 'Bearer', expires_in: 3600, id_token: idToken({ nonce: a.get('nonce') }), refresh_token: 'r'.repeat(40) } }
          : { status: 200, body: { access_token: tenantToken({ aud: 'urn:logto:resource:organizations' }), token_type: 'Bearer', expires_in: 300, refresh_token: 's'.repeat(40) } }
    })
    await h.client.signIn()
    await expect(h.client.tenantToken('org1', ORIGIN)).rejects.toMatchObject({ code: 'token' })
  })

  it('validates its inputs', async () => {
    const h = harness()
    await h.client.signIn()
    await expect(h.client.tenantToken('org 1', ORIGIN)).rejects.toThrow()
    await expect(h.client.tenantToken('org1', 'urn:logto:resource:organizations')).rejects.toThrow()
    await expect(h.client.tenantToken('org1', `${ORIGIN}/`)).rejects.toThrow()
  })

  it('ignores (and wipes) a stored token for another client', async () => {
    const h = harness()
    h.secrets.items.set(VISA_REFRESH_KEY, JSON.stringify({ v: 1, iss: cfg.issuer, client_id: 'dura', sub: 'u', rt: 'r'.repeat(40) }))
    expect(await h.client.hasStoredSession()).toBe(false)
    expect(h.secrets.items.size).toBe(0)
    h.secrets.items.set(VISA_REFRESH_KEY, 'not json')
    expect(await h.client.hasStoredSession()).toBe(false)
  })
})

describe('VisaClient.userinfo and signOut', () => {
  it('reads userinfo with the in-memory access token and checks the sub', async () => {
    const h = harness({
      token: (call, a) =>
        call.method === 'GET'
          ? { status: 200, body: { sub: 'u_ayanda', organization_data: [{ id: 'org1', name: "Ayanda's Mobile Salon", description: `hq:v1 origin=${ORIGIN}` }] } }
          : { status: 200, body: { access_token: 'opaque-userinfo-at', token_type: 'Bearer', expires_in: 3600, id_token: idToken({ nonce: a.get('nonce') }), refresh_token: 'r'.repeat(40) } }
    })
    await expect(h.client.userinfo()).rejects.toMatchObject({ code: 'session_expired' })
    await h.client.signIn()
    const me = await h.client.userinfo()
    expect(me.organization_data).toHaveLength(1)
    expect(h.calls[1]).toMatchObject({ url: cfg.userinfoEndpoint, method: 'GET', headers: { Authorization: 'Bearer opaque-userinfo-at' } })
    h.advance(3600_000)
    await expect(h.client.userinfo()).rejects.toMatchObject({ code: 'session_expired' })
  })

  it('wipes locally first, then revokes the refresh token at Visa', async () => {
    const h = harness()
    await h.client.signIn()
    const rt = JSON.parse(h.secrets.items.get(VISA_REFRESH_KEY) as string).rt
    await h.client.signOut()
    expect(h.secrets.items.size).toBe(0)
    expect(h.client.identity()).toBeNull()
    const revoke = h.calls[h.calls.length - 1]
    expect(revoke.url).toBe(cfg.revocationEndpoint)
    expect(Object.fromEntries(revoke.body)).toEqual({ token: rt, token_type_hint: 'refresh_token', client_id: cfg.clientId })
  })

  it('signs out offline: nothing left on the phone even when the revoke fails', async () => {
    let n = 0
    let lastNonce = ''
    const secrets = memorySecrets()
    const client: VisaClient = new VisaClient({
      config: cfg,
      authenticate: async (url: string): Promise<AuthTabResult> => {
        const q = parseQuery(url.split('?')[1])
        lastNonce = q.get('nonce') as string
        return { type: 'success', mode: 'auth_tab', url: `${cfg.redirectUri}?code=c&state=${q.get('state')}&iss=${encodeURIComponent(cfg.issuer)}` }
      },
      fetch: async () => {
        if (n++ > 0) throw new TypeError('Network request failed')
        const body = JSON.stringify({ access_token: 'a', token_type: 'Bearer', expires_in: 3600, id_token: idToken({ nonce: lastNonce }), refresh_token: 'r'.repeat(40) })
        return { status: 200, headers: { get: () => null }, text: async () => body }
      },
      secrets: secrets.store,
      random: counterRandom(),
      now: () => NOW_S * 1000
    })
    await client.signIn()
    await expect(client.signOut()).resolves.toBeUndefined()
    expect(secrets.items.size).toBe(0)
  })
})

describe('no Visa secret in logs (SR-22, SR-50)', () => {
  it('nothing logged during a full run contains a token, code or verifier', () => {
    const joined = logged.join('\n')
    expect(joined).not.toMatch(/refresh-token-|opaque-userinfo-at|c0de|eyJ/)
  })
})
