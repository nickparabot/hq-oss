/**
 * @jest-environment node
 */
import { createHash, createPublicKey, verify } from 'node:crypto'

import type { HttpFetch } from '../backends/client'
import type { BackendRecord } from '../backends/store'
import { aliasFor } from '../pairing/key-api'
import { VISA_PAIR_HEADER_JSON } from './pair'
import { createSoftDeviceKey } from '../testing/soft-device-key'
import type { Business } from './businesses'
import { VisaError } from './errors'
import {
  VisaLinkError,
  linkVisaIdentity,
  visaLinkErrorText,
  type VisaLinkDeps
} from './link'
import { registrationNonce } from './pkce'

const ORIGIN = 'https://hq-test.ourco.example'
const NOW = 1_800_000_000
const CHALLENGE = 'c'.repeat(43)
const TENANT = 'eyJ0ZW5hbnQ.eyJzdW...c2ln'
const PROMPT = { title: 'Link?' }
const BIZ: Business = { orgId: 'orgayanda01', name: "Ayanda's Mobile Salon", origin: ORIGIN, host: 'hq-test.ourco.example', role: 'owner' }

function reply(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, text: async () => (body === undefined ? '' : JSON.stringify(body)) }
}

function record(over: Partial<BackendRecord> = {}): BackendRecord {
  return {
    id: 'b1',
    origin: ORIGIN,
    deviceId: 'd_abcdefabcdef',
    label: 'Kuda S26',
    name: 'Kuda S26',
    profile: '',
    status: 'active',
    pairedAt: NOW - 3600,
    fingerprint: 'AAAA:BBBB:CCCC:DDDD',
    securityLevel: 'tee',
    approvalKey: true,
    ...over
  }
}

const created = (over: Record<string, unknown> = {}) =>
  reply(201, {
    device_id: 'd_abcdefabcdef',
    status: 'active',
    label: 'Kuda S26',
    applied: true,
    role: 'owner',
    link_role: 'owner',
    approver: '',
    pending_until: null,
    backend_origin: ORIGIN,
    ...over
  })

const happy = (over: Record<string, unknown> = {}) =>
  (url: string) => (url.endsWith('/challenge') ? reply(201, { challenge: CHALLENGE }) : created(over))

async function setup(
  server: (url: string, init: Parameters<HttpFetch>[1], n: number) => ReturnType<typeof reply>,
  { keys = true, business = BIZ, rec = record() } = {}
) {
  const k = createSoftDeviceKey()
  if (keys) {
    await k.generateKey(aliasFor('transport', rec.id), 'transport')
    await k.generateKey(aliasFor('approval', rec.id), 'approval')
  }
  const calls: { url: string; init: Parameters<HttpFetch>[1] }[] = []
  const fetch: HttpFetch = async (url, init) => {
    calls.push({ url, init })
    return server(url, init, calls.length)
  }
  const nonces: (string | undefined)[] = []
  const resources: (string[] | undefined)[] = []
  const deps: VisaLinkDeps = {
    keys: k,
    fetch,
    nowSeconds: () => NOW,
    visa: {
      signIn: async (opts = {}) => {
        nonces.push(opts.nonce)
        resources.push(opts.resources)
        return { idToken: `id-token-for-${opts.nonce}`, identity: { sub: 'u_ayanda', authTime: NOW - 10, organizations: [], organizationRoles: [] } }
      },
      tenantToken: async () => ({ token: TENANT, claims: { sub: 'u_ayanda' } as never }),
      checkMembership: async () => undefined
    }
  }
  return { keys: k, calls, nonces, resources, deps, business, rec }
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

describe('Visa link step (SR-43, pairing.md 10.6)', () => {
  it('signs the proof with the key the connector already has, and attaches the identity in place', async () => {
    const t = await setup(happy())
    const transportAlias = aliasFor('transport', t.rec.id)
    const transport = (await t.keys.getPublicKey(transportAlias))!
    const approval = (await t.keys.getPublicKey(aliasFor('approval', t.rec.id)))!

    const out = await linkVisaIdentity(t.business, t.rec, t.deps, PROMPT)

    // One fingerprint prompt (Class 3 gate), on the approval key this phone paired with.
    expect(t.keys.prompts).toEqual([PROMPT])
    expect(t.calls.map((c) => c.url)).toEqual([`${ORIGIN}/api/plugins/hq/pair/visa/challenge`, `${ORIGIN}/api/plugins/hq/pair/visa`])

    const ch = decode(bearer(t.calls[0].init))
    expect(ch.header).toBe(VISA_PAIR_HEADER_JSON)
    expect(ch.payload.stage).toBe('challenge')
    expect(verifies(bearer(t.calls[0].init), { ...transport, kty: 'EC', crv: 'P-256' })).toBe(true)

    // SR-38: the sign-in nonce binds this challenge to THIS key; the resource is the tenant origin.
    const jkt = createHash('sha256').update(JSON.stringify({ crv: 'P-256', kty: 'EC', x: transport.x, y: transport.y })).digest('base64url')
    expect(t.nonces).toEqual([registrationNonce(CHALLENGE, jkt)])
    expect(t.resources).toEqual([[ORIGIN]])

    const proof = decode(bearer(t.calls[1].init))
    expect(proof.header).toBe(VISA_PAIR_HEADER_JSON)
    expect(verifies(bearer(t.calls[1].init), { ...transport, kty: 'EC', crv: 'P-256' })).toBe(true)
    expect(proof.payload).toEqual({
      stage: 'link',
      jwk: { kty: 'EC', crv: 'P-256', x: transport.x, y: transport.y },
      approval_jwk: { kty: 'EC', crv: 'P-256', x: approval.x, y: approval.y },
      name: 'Kuda S26',
      nonce: CHALLENGE,
      ath: createHash('sha256').update(TENANT, 'ascii').digest('base64url'),
      aud: ORIGIN,
      iat: NOW,
      exp: NOW + 60,
      jti: expect.stringMatching(/^[A-Za-z0-9_-]{16,128}$/)
    })
    expect(JSON.parse(String(t.calls[1].init.body))).toEqual({ visa_token: TENANT, id_token: `id-token-for-${t.nonces[0]}` })

    expect(out).toMatchObject({ applied: true, role: 'owner', approver: 'self', pendingUntil: undefined })
    // The same device, same keys, nothing removed: the record keeps its identity and gains the seat.
    expect(out.record).toMatchObject({
      id: 'b1',
      deviceId: 'd_abcdefabcdef',
      status: 'active',
      approvalKey: true,
      role: 'owner',
      visaOrg: 'orgayanda01',
      business: "Ayanda's Mobile Salon",
      displayName: "Ayanda's Mobile Salon"
    })
  })

  it('a staff/viewer seat stays pending on the owner phone and the phone keeps its pairing', async () => {
    const t = await setup(happy({ applied: false, role: null, link_role: 'staff', approver: 'owner', pending_until: NOW + 600 }), {
      business: { ...BIZ, role: 'staff' }
    })
    const out = await linkVisaIdentity(t.business, t.rec, t.deps, PROMPT)
    expect(out).toMatchObject({ applied: false, role: 'staff', approver: 'owner', pendingUntil: NOW + 600 })
    expect(out.record).toMatchObject({ role: 'staff', approver: 'owner', pendingUntil: NOW + 600, status: 'active' })
  })

  it('refuses a phone that is not active before any key or network work', async () => {
    const t = await setup(happy(), { rec: record({ status: 'pending' }), keys: false })
    await expect(linkVisaIdentity(t.business, t.rec, t.deps, PROMPT)).rejects.toMatchObject({ code: 'device_not_active' })
    expect(t.calls).toHaveLength(0)
    expect(t.keys.prompts).toEqual([])
  })

  it('refuses when the pairing has no approval key (it cannot become an approver)', async () => {
    const t = await setup(happy(), { keys: false })
    await t.keys.generateKey(aliasFor('transport', 'b1'), 'transport')
    await expect(linkVisaIdentity(t.business, t.rec, t.deps, PROMPT)).rejects.toMatchObject({ code: 'no_approval_key' })
    expect(t.calls).toHaveLength(0)
  })

  it.each([
    [404, { error: 'unknown_device' }, 'unknown_device'],
    [409, { error: 'device_not_active' }, 'device_not_active'],
    [409, { error: 'device_already_linked' }, 'device_already_linked'],
    [409, { error: 'key_already_registered' }, 'key_already_registered'],
    [400, { error: 'approval_key_reused' }, 'key_already_registered'],
    [409, { error: 'owner_recovery_unsupported' }, 'owner_recovery_unsupported'],
    [403, { error: 'role' }, 'role'],
    [429, { error: 'too_many_pending' }, 'too_many_pending'],
    [404, { error: 'visa_disabled' }, 'visa_disabled'],
    [500, {}, 'server']
  ])('link %i %j -> %s, with copy that says what to do', async (status, body, code) => {
    const t = await setup((url) => (url.endsWith('/challenge') ? reply(201, { challenge: CHALLENGE }) : reply(status, body)))
    await expect(linkVisaIdentity(t.business, t.rec, t.deps, PROMPT)).rejects.toMatchObject({ code })
    expect(visaLinkErrorText(code as never, BIZ.name).length).toBeGreaterThan(10)
    expect(visaLinkErrorText(code as never, BIZ.name)).not.toMatch(/contact Kudapara/i)
  })

  it('auth_stale re-runs the challenge and sign-in once, then gives up', async () => {
    let n = 0
    const t = await setup((url) => {
      if (url.endsWith('/challenge')) return reply(201, { challenge: CHALLENGE })
      n += 1
      return n === 1 ? reply(401, { error: 'visa_token', reason: 'auth_stale' }) : created()
    })
    const out = await linkVisaIdentity(t.business, t.rec, t.deps, PROMPT)
    expect(out.applied).toBe(true)
    expect(t.calls).toHaveLength(4)
    expect(t.nonces).toHaveLength(2)
  })

  it('a connector that names another device is refused (no record is rewritten)', async () => {
    const t = await setup(happy({ device_id: 'd_otherother' }))
    await expect(linkVisaIdentity(t.business, t.rec, t.deps, PROMPT)).rejects.toMatchObject({ code: 'server' })
  })

  it('a cancelled fingerprint prompt stops before the network and keeps the pairing', async () => {
    const t = await setup(happy())
    t.keys.failNextBiometric = 'biometric_cancelled'
    await expect(linkVisaIdentity(t.business, t.rec, t.deps, PROMPT)).rejects.toMatchObject({ code: 'biometric_cancelled' })
    expect(t.calls).toHaveLength(0)
    expect(t.keys.entries.size).toBe(2) // both keys are still there: the pairing is untouched
  })

  it('Visa MFA during the link becomes mfa_required; cancel passes through', async () => {
    const t = await setup(happy(), { business: { ...BIZ, role: 'owner' } })
    const mfa = await setup(happy())
    mfa.deps.visa.checkMembership = async () => {
      throw new VisaError('mfa_required')
    }
    await expect(linkVisaIdentity(mfa.business, mfa.rec, mfa.deps, PROMPT)).rejects.toMatchObject({ code: 'mfa_required' })
    expect(mfa.calls).toHaveLength(0)

    t.deps.visa.signIn = async () => {
      throw new VisaError('cancelled')
    }
    await expect(linkVisaIdentity(t.business, t.rec, t.deps, PROMPT)).rejects.toBeInstanceOf(VisaError)
  })

  it('a business with no seat for this account is refused before any key use', async () => {
    const t = await setup(happy(), { business: { ...BIZ, role: null }, keys: false })
    await expect(linkVisaIdentity(t.business, t.rec, t.deps, PROMPT)).rejects.toBeInstanceOf(VisaLinkError)
    expect(t.calls).toHaveLength(0)
  })
})
