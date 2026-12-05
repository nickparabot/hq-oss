/**
 * @jest-environment node
 */
import { createHash, createPublicKey, verify } from 'node:crypto'

import type { HttpFetch } from '../backends/client'
import { BackendStore } from '../backends/store'
import { createSoftDeviceKey } from '../testing/soft-device-key'
import type { Business } from './businesses'
import { VisaError } from './errors'
import {
  VISA_PAIR_HEADER_JSON,
  VisaPairError,
  checkBusinessAccess,
  prepareVisaPairing,
  redeemVisaPairing,
  replyError,
  visaPairErrorText,
  type VisaPairClient,
  type VisaPairDeps
} from './pair'
import { registrationNonce } from './pkce'

const ORIGIN = 'https://hq-test.ourco.example'
const NOW = 1_800_000_000
const BUSINESS: Business = { orgId: 'orgayanda01', name: "Ayanda's Mobile Salon", origin: ORIGIN, host: 'hq-test.ourco.example', role: 'owner' }
const PROMPT = { title: 'Set up?' }
const CHALLENGE = 'c'.repeat(43)
const TENANT = 'eyJ0ZW5hbnQ.eyJzdWIiOiJ1In0.c2ln'

function reply(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, text: async () => (body === undefined ? '' : JSON.stringify(body)) }
}

function memKv() {
  const mem = new Map<string, string>()
  return {
    mem,
    getItemAsync: async (k: string) => mem.get(k) ?? null,
    setItemAsync: async (k: string, v: string) => void mem.set(k, v),
    deleteItemAsync: async (k: string) => void mem.delete(k)
  }
}

function fakeVisa(over: Partial<VisaPairClient> = {}) {
  const nonces: (string | undefined)[] = []
  const resources: (string[] | undefined)[] = []
  const visa: VisaPairClient = {
    signIn: async (opts = {}) => {
      nonces.push(opts.nonce)
      resources.push(opts.resources)
      return { idToken: `id-token-for-${opts.nonce}`, identity: { sub: 'u_ayanda', authTime: NOW - 10, organizations: [], organizationRoles: [] } }
    },
    tenantToken: async () => ({ token: TENANT, claims: { sub: 'u_ayanda' } as never }),
    checkMembership: async () => undefined,
    ...over
  }
  return { visa, nonces, resources }
}

function setup(server: (url: string, init: Parameters<HttpFetch>[1], n: number) => ReturnType<typeof reply>, visaOver: Partial<VisaPairClient> = {}) {
  const keys = createSoftDeviceKey()
  const kv = memKv()
  const store = new BackendStore(kv)
  const calls: { url: string; init: Parameters<HttpFetch>[1] }[] = []
  const fetch: HttpFetch = async (url, init) => {
    calls.push({ url, init })
    return server(url, init, calls.length)
  }
  const v = fakeVisa(visaOver)
  const deps: VisaPairDeps = { keys, fetch, store, visa: v.visa, nowSeconds: () => NOW }
  return { keys, kv, store, calls, deps, ...v }
}

const created = (over: Record<string, unknown> = {}) =>
  reply(201, { device_id: 'd_abcdefabcdef', status: 'pending', label: "Ayanda's phone", role: 'owner', approver: 'ops', pending_until: NOW + 1800, backend_origin: ORIGIN, ...over })

function happy(over: Record<string, unknown> = {}) {
  return (url: string) => (url.endsWith('/challenge') ? reply(201, { challenge: CHALLENGE }) : created(over))
}

function decode(jws: string) {
  const [h, p, s] = jws.split('.')
  return { header: Buffer.from(h, 'base64url').toString(), payload: JSON.parse(Buffer.from(p, 'base64url').toString()), h, p, s }
}

function bearer(init: Parameters<HttpFetch>[1]): string {
  return String((init.headers as Record<string, string>).Authorization).replace(/^Bearer /, '')
}

function verifies(jws: string, jwk: { kty: string; crv: string; x: string; y: string }): boolean {
  const { h, p, s } = decode(jws)
  return verify('sha256', Buffer.from(`${h}.${p}`), { key: createPublicKey({ key: jwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url'))
}

describe('Visa pairing flow (pairing.md 10)', () => {
  it('challenge -> nonce-bound sign-in -> tenant token -> ath-bound register -> pending record', async () => {
    const t = setup(happy())
    const prepared = await prepareVisaPairing(BUSINESS, " Ayanda's phone ", t.deps, PROMPT)
    expect(t.keys.prompts).toEqual([PROMPT])
    expect(t.keys.entries.size).toBe(2)
    const out = await redeemVisaPairing(BUSINESS, prepared, t.deps)

    expect(t.calls.map((c) => c.url)).toEqual([`${ORIGIN}/api/plugins/hq/pair/visa/challenge`, `${ORIGIN}/api/plugins/hq/pair/visa`])

    const ch = decode(bearer(t.calls[0].init))
    expect(ch.header).toBe(VISA_PAIR_HEADER_JSON)
    expect(ch.payload).toEqual({ stage: 'challenge', jwk: prepared.jwk, aud: ORIGIN, iat: NOW, exp: NOW + 60, jti: expect.stringMatching(/^[A-Za-z0-9_-]{16,128}$/) })
    expect(verifies(bearer(t.calls[0].init), prepared.jwk)).toBe(true)
    expect(t.calls[0].init.body).toBeUndefined()

    // SR-38: the sign-in's nonce binds this challenge to THIS key; the resource is the tenant.
    expect(t.nonces).toEqual([registrationNonce(CHALLENGE, prepared.jkt)])
    expect(t.resources).toEqual([[ORIGIN]])

    const reg = decode(bearer(t.calls[1].init))
    expect(reg.header).toBe(VISA_PAIR_HEADER_JSON)
    expect(verifies(bearer(t.calls[1].init), prepared.jwk)).toBe(true)
    expect(reg.payload).toEqual({
      stage: 'register',
      jwk: prepared.jwk,
      approval_jwk: prepared.approvalJwk,
      name: "Ayanda's phone",
      nonce: CHALLENGE,
      ath: createHash('sha256').update(TENANT, 'ascii').digest('base64url'),
      aud: ORIGIN,
      iat: NOW,
      exp: NOW + 60,
      jti: expect.stringMatching(/^[A-Za-z0-9_-]{16,128}$/)
    })
    expect(reg.payload.jti).not.toBe(ch.payload.jti)
    expect(reg.payload.approval_jwk).not.toEqual(reg.payload.jwk)
    expect(JSON.parse(String(t.calls[1].init.body))).toEqual({ visa_token: TENANT, id_token: `id-token-for-${t.nonces[0]}` })

    expect(out).toMatchObject({ role: 'owner', approver: 'ops', pendingUntil: NOW + 1800 })
    expect(out.record).toMatchObject({ origin: ORIGIN, deviceId: 'd_abcdefabcdef', status: 'pending', role: 'owner', approver: 'ops', visaOrg: 'orgayanda01', business: "Ayanda's Mobile Salon", displayName: "Ayanda's Mobile Salon", approvalKey: true })
    // Identifiers only: no Visa token reaches storage (SR-50).
    const stored = [...t.kv.mem.values()].join('\n')
    expect(stored).not.toContain(TENANT)
    expect(stored).not.toContain('id-token')
  })

  it('a viewer is pending on the owner, and the window is capped at 30 min', async () => {
    const t = setup(happy({ role: 'viewer', approver: 'owner', pending_until: NOW + 99_999 }))
    const out = await redeemVisaPairing(BUSINESS, await prepareVisaPairing(BUSINESS, 'Kuda', t.deps, PROMPT), t.deps)
    expect(out).toMatchObject({ role: 'viewer', approver: 'owner', pendingUntil: NOW + 1800 })
  })

  it('auth_stale re-runs challenge + sign-in once with the same keys, then gives up', async () => {
    let regs = 0
    const t = setup((url) => {
      if (url.endsWith('/challenge')) return reply(201, { challenge: CHALLENGE })
      regs += 1
      return regs === 1 ? reply(401, { error: 'visa_token', reason: 'auth_stale' }) : created()
    })
    const prepared = await prepareVisaPairing(BUSINESS, 'A', t.deps, PROMPT)
    await redeemVisaPairing(BUSINESS, prepared, t.deps)
    expect(t.calls).toHaveLength(4)
    expect(t.nonces).toHaveLength(2)

    const t2 = setup((url) => (url.endsWith('/challenge') ? reply(201, { challenge: CHALLENGE }) : reply(401, { error: 'visa_token', reason: 'auth_stale' })))
    const p2 = await prepareVisaPairing(BUSINESS, 'A', t2.deps, PROMPT)
    await expect(redeemVisaPairing(BUSINESS, p2, t2.deps)).rejects.toMatchObject({ code: 'auth_stale' })
    expect(t2.calls).toHaveLength(4)
    expect(t2.keys.entries.size).toBe(0)
  })

  it.each([
    [404, { error: 'visa_disabled' }, 'visa_disabled'],
    [409, { error: 'owner_not_enrolled' }, 'owner_not_enrolled'],
    [409, { error: 'owner_recovery_unsupported' }, 'owner_recovery_unsupported'],
    [409, { error: 'key_already_registered' }, 'key_already_registered'],
    [410, { error: 'challenge_unavailable' }, 'challenge_unavailable'],
    [401, { error: 'challenge_key_mismatch' }, 'challenge_unavailable'],
    [429, { error: 'too_many_pending' }, 'too_many_pending'],
    [429, { error: 'rate_limited' }, 'rate_limited'],
    [401, { error: 'visa_token', reason: 'kid_unknown' }, 'kid_unknown'],
    [401, { error: 'visa_token', reason: 'time' }, 'clock'],
    [401, { error: 'visa_token', reason: 'org' }, 'rejected'],
    [401, { error: 'visa_token', reason: 'aud_generic_org_token' }, 'rejected'],
    [401, 'Unauthorized', 'unauthorized'],
    [500, {}, 'server']
  ])('register %i %j -> %s, both keys deleted, nothing stored', async (status, body, code) => {
    const t = setup((url) => (url.endsWith('/challenge') ? reply(201, { challenge: CHALLENGE }) : reply(status, body)))
    const prepared = await prepareVisaPairing(BUSINESS, 'A', t.deps, PROMPT)
    await expect(redeemVisaPairing(BUSINESS, prepared, t.deps)).rejects.toMatchObject({ code })
    expect(t.keys.entries.size).toBe(0)
    expect(t.kv.mem.size).toBe(0)
    expect(visaPairErrorText(code as never, BUSINESS.name)).toBeTruthy()
  })

  it('a challenge refusal stops before Visa opens', async () => {
    const t = setup(() => reply(404, { error: 'visa_disabled' }))
    const prepared = await prepareVisaPairing(BUSINESS, 'A', t.deps, PROMPT)
    await expect(redeemVisaPairing(BUSINESS, prepared, t.deps)).rejects.toMatchObject({ code: 'visa_disabled' })
    expect(t.nonces).toHaveLength(0)
    expect(t.keys.entries.size).toBe(0)
  })

  it('Visa MFA / membership refusals during the tenant token become flow codes; cancel passes through', async () => {
    for (const [visaCode, code] of [
      ['mfa_required', 'mfa_required'],
      ['not_member', 'not_member'],
      ['cancelled', null]
    ] as const) {
      const t = setup(happy(), {
        tenantToken: async () => {
          throw new VisaError(visaCode)
        }
      })
      const prepared = await prepareVisaPairing(BUSINESS, 'A', t.deps, PROMPT)
      const err = await redeemVisaPairing(BUSINESS, prepared, t.deps).catch((e: unknown) => e)
      if (code) expect(err).toMatchObject({ name: 'VisaPairError', code })
      else expect(err).toMatchObject({ name: 'VisaError', code: 'cancelled' })
      expect(t.calls).toHaveLength(1)
      expect(t.keys.entries.size).toBe(0)
    }
  })

  it('refuses a tenant token for another user than the sign-in', async () => {
    const t = setup(happy(), { tenantToken: async () => ({ token: TENANT, claims: { sub: 'u_mallory' } as never }) })
    const prepared = await prepareVisaPairing(BUSINESS, 'A', t.deps, PROMPT)
    await expect(redeemVisaPairing(BUSINESS, prepared, t.deps)).rejects.toMatchObject({ code: 'token' })
    expect(t.calls).toHaveLength(1)
  })

  it.each([
    [{ backend_origin: 'https://evil.example.com' }, 'origin_mismatch'],
    [{ role: 'admin' }, 'server'],
    [{ approver: 'nobody' }, 'server'],
    [{ device_id: '../x' }, 'server']
  ])('refuses a 201 with %j', async (over, code) => {
    const t = setup(happy(over))
    const prepared = await prepareVisaPairing(BUSINESS, 'A', t.deps, PROMPT)
    await expect(redeemVisaPairing(BUSINESS, prepared, t.deps)).rejects.toMatchObject({ code })
    expect(t.keys.entries.size).toBe(0)
  })

  it('a refused Class 3 prompt leaves no key', async () => {
    const t = setup(happy())
    t.keys.signWithBiometric = async () => {
      throw Object.assign(new Error('cancel'), { code: 'cancelled' })
    }
    await expect(prepareVisaPairing(BUSINESS, 'A', t.deps, PROMPT)).rejects.toThrow()
    expect(t.keys.entries.size).toBe(0)
  })

  it('checkBusinessAccess maps the 403s before any key exists', async () => {
    const mk = (code: 'mfa_required' | 'not_member' | 'forbidden' | 'network') => ({
      checkMembership: async () => {
        throw new VisaError(code)
      }
    })
    await expect(checkBusinessAccess(BUSINESS, mk('mfa_required'))).rejects.toEqual(new VisaPairError('mfa_required'))
    await expect(checkBusinessAccess(BUSINESS, mk('not_member'))).rejects.toMatchObject({ code: 'not_member' })
    await expect(checkBusinessAccess(BUSINESS, mk('forbidden'))).rejects.toMatchObject({ code: 'not_member' })
    await expect(checkBusinessAccess(BUSINESS, mk('network'))).rejects.toMatchObject({ name: 'VisaError', code: 'network' })
    await expect(checkBusinessAccess(BUSINESS, { checkMembership: async () => undefined })).resolves.toBeUndefined()
  })

  it('replyError never echoes an unknown reason string', () => {
    expect(replyError({ status: 401, body: { error: 'visa_token', reason: 'x'.repeat(200) } }).message).toBe('rejected')
  })

  it('copy names the business', () => {
    expect(visaPairErrorText('mfa_required', "Ayanda's Mobile Salon")).toBe("Your account needs two-step protection before you can use Ayanda's Mobile Salon.")
    expect(visaPairErrorText('visa_disabled', "Ayanda's Mobile Salon")).toContain('needs an update')
  })
})
