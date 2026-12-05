/**
 * @jest-environment node
 */
import { randomBytes } from 'node:crypto'

import { BackendHttpError, DeviceClient, waitForActivation, type HttpFetch } from '../backends/client'
import { checkConnection, type SocketLike } from '../backends/connect'
import { BackendStore, BACKENDS_KEY, type BackendRecord } from '../backends/store'
import { createSoftDeviceKey } from '../testing/soft-device-key'
import { PAIR_ERROR_TEXT, PairError, preparePairing, redeemPairing, type PairDeps } from './flow'
import { holdPairing, peekPairing, clearPairing } from './pending'
import { parsePairingUri } from './protocol'

const ORIGIN = 'https://hq-dev.ourhost.example'
const URI = `hq-pair:v1?b=${encodeURIComponent(ORIGIN)}&id=ABCD1234&s=${randomBytes(32).toString('base64url')}`
const PROMPT = { title: 'Pair?' }

function memKv() {
  const mem = new Map<string, string>()
  return {
    mem,
    getItemAsync: async (k: string) => mem.get(k) ?? null,
    setItemAsync: async (k: string, v: string) => void mem.set(k, v),
    deleteItemAsync: async (k: string) => void mem.delete(k)
  }
}

function reply(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, text: async () => (body === undefined ? '' : JSON.stringify(body)) }
}

function setup(fetchImpl: HttpFetch) {
  const keys = createSoftDeviceKey()
  const kv = memKv()
  const store = new BackendStore(kv)
  const calls: { url: string; init: Parameters<HttpFetch>[1] }[] = []
  const fetch: HttpFetch = async (url, init) => {
    calls.push({ url, init })
    return fetchImpl(url, init)
  }
  const deps: PairDeps = { keys, fetch, store, nowSeconds: () => 1_800_000_000 }
  return { keys, kv, store, calls, deps }
}

const created = (over: Record<string, unknown> = {}) =>
  reply(201, { device_id: 'd_abc', status: 'pending', label: 'Kuda S26', profile: '', backend_origin: ORIGIN, ...over })

describe('pairing flow', () => {
  it('generates both keys, gates on Class 3, redeems once, stores identifiers only', async () => {
    const t = setup(async () => created())
    const input = parsePairingUri(URI)
    const prepared = await preparePairing(input, '  Kuda S26  ', t.deps, PROMPT)
    expect(t.keys.prompts).toEqual([PROMPT])
    expect(prepared.name).toBe('Kuda S26')
    expect(t.keys.entries.size).toBe(2)
    const { record } = await redeemPairing(input, prepared, t.deps)

    expect(t.calls).toHaveLength(1)
    expect(t.calls[0].url).toBe(`${ORIGIN}/api/plugins/hq/pair/redeem`)
    expect(t.calls[0].init.method).toBe('POST')
    expect(t.calls[0].init.headers.Authorization).toMatch(/^Bearer eyJhbGciOiJFUzI1NiIsInR5cCI6ImhxLXBhaXIrand0In0\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{86}$/)
    expect(record).toMatchObject({ origin: ORIGIN, deviceId: 'd_abc', status: 'pending', label: 'Kuda S26', name: 'Kuda S26', approvalKey: true })
    expect(record.fingerprint).toMatch(/^[A-Za-z0-9_-]{4}(:[A-Za-z0-9_-]{4}){3}$/)
    // Stored record carries no secret or token.
    const stored = t.kv.mem.get(BACKENDS_KEY) ?? ''
    expect(stored).toContain('d_abc')
    expect(stored).not.toMatch(/eyJ|secret|mac/i)
  })

  it('a cancelled biometric aborts before any request and deletes both keys', async () => {
    const t = setup(async () => created())
    t.keys.failNextBiometric = 'biometric_cancelled'
    await expect(preparePairing(parsePairingUri(URI), 'Kuda', t.deps, PROMPT)).rejects.toMatchObject({ code: 'biometric_cancelled' })
    expect(t.calls).toHaveLength(0)
    expect(t.keys.entries.size).toBe(0)
  })

  it.each([
    [410, { error: 'pairing_unavailable' }, 'pairing_unavailable'],
    [401, { error: 'bad_mac' }, 'bad_mac'],
    [401, { detail: 'Unauthorized' }, 'unauthorized'],
    [409, { error: 'key_already_registered' }, 'key_already_registered'],
    [429, { error: 'rate_limited' }, 'rate_limited'],
    [500, {}, 'server']
  ])('HTTP %i %j -> %s, keys deleted, nothing stored', async (status, body, code) => {
    const t = setup(async () => reply(status, body))
    const input = parsePairingUri(URI)
    const prepared = await preparePairing(input, 'Kuda', t.deps, PROMPT)
    const err = await redeemPairing(input, prepared, t.deps).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(PairError)
    expect((err as PairError).code).toBe(code)
    expect((err as PairError).message).toBe(PAIR_ERROR_TEXT[code as keyof typeof PAIR_ERROR_TEXT])
    expect(t.keys.entries.size).toBe(0)
    expect(await t.store.list()).toEqual([])
  })

  it('refuses a redeem answered for another origin', async () => {
    const t = setup(async () => created({ backend_origin: 'https://evil.example' }))
    const input = parsePairingUri(URI)
    const prepared = await preparePairing(input, 'Kuda', t.deps, PROMPT)
    await expect(redeemPairing(input, prepared, t.deps)).rejects.toMatchObject({ code: 'origin_mismatch' })
    expect(t.keys.entries.size).toBe(0)
  })

  it('maps a network failure to "network"', async () => {
    const t = setup(async () => {
      throw new TypeError('Network request failed')
    })
    const input = parsePairingUri(URI)
    const prepared = await preparePairing(input, 'Kuda', t.deps, PROMPT)
    await expect(redeemPairing(input, prepared, t.deps)).rejects.toMatchObject({ code: 'network' })
  })

  it('holds the scanned input in memory only, and expires it', () => {
    const input = parsePairingUri(URI)
    holdPairing(input, 1000)
    expect(peekPairing(2000)).toBe(input)
    expect(peekPairing(1000 + 5 * 60_000 + 1)).toBeUndefined()
    holdPairing(input)
    clearPairing()
    expect(peekPairing()).toBeUndefined()
  })
})

async function pairedClient(fetchImpl: HttpFetch) {
  const keys = createSoftDeviceKey()
  await keys.generateKey('hq.t.b1', 'transport')
  const calls: { url: string; init: Parameters<HttpFetch>[1] }[] = []
  const client = new DeviceClient(
    { id: 'b1', origin: ORIGIN, deviceId: 'd_abc' },
    {
      keys,
      fetch: async (url, init) => {
        calls.push({ url, init })
        return fetchImpl(url, init)
      },
      nowSeconds: () => 1_800_000_000
    }
  )
  return { client, calls }
}

describe('device client', () => {
  it('mints a fresh single-use token for every request', async () => {
    const { client, calls } = await pairedClient(async () => reply(200, { devices: [] }))
    await client.devices()
    await client.devices()
    const tokens = calls.map((c) => c.init.headers.Authorization)
    expect(tokens[0]).not.toBe(tokens[1])
    expect(tokens[0]).toMatch(/^Bearer eyJhbGciOiJFUzI1NiIsInR5cCI6ImhxLWRldmljZStqd3QifQ\./)
    const payload = JSON.parse(Buffer.from(tokens[0].split('.')[1], 'base64url').toString())
    expect(payload).toMatchObject({ sub: 'd_abc', aud: ORIGIN, iat: 1_800_000_000, exp: 1_800_000_060 })
  })

  it('uses only edge-allowlisted routes', async () => {
    const { client, calls } = await pairedClient(async (url) => reply(200, url.endsWith('ws-ticket') ? { ticket: 'T'.repeat(43) } : { devices: [] }))
    await client.capabilities()
    await client.devices()
    await client.revoke('d_other')
    await client.wsTicket()
    expect(calls.map((c) => `${c.init.method} ${c.url.slice(ORIGIN.length)}`)).toEqual([
      'GET /api/plugins/hq/capabilities',
      'GET /api/plugins/hq/devices',
      'DELETE /api/plugins/hq/devices/d_other',
      'POST /api/auth/ws-ticket'
    ])
    expect(() => client.revoke('../admin')).toThrow('bad device id')
    expect(client.wsUrl()).toBe('wss://hq-dev.ourhost.example/api/ws')
    expect(DeviceClient.wsProtocols('abc')).toEqual(['hermes-gateway-v1', 'hermes-gateway-ticket.abc'])
  })

  it('surfaces HTTP errors with the server code', async () => {
    const { client } = await pairedClient(async () => reply(401, { error: 'nope' }))
    await expect(client.capabilities()).rejects.toEqual(new BackendHttpError(401, 'nope'))
  })

  it('activation poll: 401 while pending, then active; times out after the window', async () => {
    let n = 0
    const { client } = await pairedClient(async () => (++n < 3 ? reply(401, {}) : reply(200, {})))
    expect(await waitForActivation(client, { sleep: async () => undefined, intervalMs: 1 })).toBe('active')
    expect(n).toBe(3)

    let t = 0
    const { client: never } = await pairedClient(async () => reply(401, {}))
    expect(await waitForActivation(never, { sleep: async () => void (t += 2500), nowMs: () => t, timeoutMs: 10_000 })).toBe('timeout')
    expect(await waitForActivation(never, { isCancelled: () => true })).toBe('cancelled')
  })
})

class FakeSocket implements SocketLike {
  onopen: SocketLike['onopen'] = null
  onmessage: SocketLike['onmessage'] = null
  onclose: SocketLike['onclose'] = null
  onerror: SocketLike['onerror'] = null
  protocol = 'hermes-gateway-v1'
  closed = false
  constructor(
    public url: string,
    public protocols: string[]
  ) {}
  close() {
    this.closed = true
  }
}

describe('checkConnection', () => {
  const ticketOk = async () => reply(200, { ticket: 'T'.repeat(43), ttl_seconds: 30 })

  it('ticket in the subprotocol, gateway.ready -> ok', async () => {
    const { client } = await pairedClient(ticketOk)
    let sock: FakeSocket | undefined
    const p = checkConnection(client, (url, protocols) => (sock = new FakeSocket(url, protocols)))
    await new Promise((r) => setTimeout(r, 0))
    expect(sock?.url).toBe('wss://hq-dev.ourhost.example/api/ws')
    expect(sock?.protocols).toEqual(['hermes-gateway-v1', `hermes-gateway-ticket.${'T'.repeat(43)}`])
    sock?.onmessage?.({ data: '{"type":"gateway.ready","payload":{}}' })
    await expect(p).resolves.toMatchObject({ ok: true, subprotocol: 'hermes-gateway-v1' })
    expect(sock?.closed).toBe(true)
  })

  it('close 4403 -> revoked', async () => {
    const { client } = await pairedClient(ticketOk)
    let sock: FakeSocket | undefined
    const p = checkConnection(client, (url, protocols) => (sock = new FakeSocket(url, protocols)))
    await new Promise((r) => setTimeout(r, 0))
    sock?.onclose?.({ code: 4403 })
    await expect(p).resolves.toMatchObject({ ok: false, reason: 'revoked' })
  })

  it('401 on the ticket -> unauthorized, no socket opened', async () => {
    const { client } = await pairedClient(async () => reply(401, {}))
    const factory = jest.fn()
    await expect(checkConnection(client, factory)).resolves.toMatchObject({ ok: false, reason: 'unauthorized' })
    expect(factory).not.toHaveBeenCalled()
  })
})

describe('backend store', () => {
  const rec: BackendRecord = {
    id: 'b1',
    origin: ORIGIN,
    deviceId: 'd1',
    label: 'Kuda',
    name: 'Kuda',
    profile: '',
    status: 'pending',
    pairedAt: 1,
    fingerprint: 'aaaa:bbbb:cccc:dddd',
    securityLevel: 'strongbox',
    approvalKey: true
  }

  it('put/update/remove; deletes the key when the last backend goes; ignores junk', async () => {
    const kv = memKv()
    const s = new BackendStore(kv)
    await s.put(rec)
    await s.put({ ...rec, id: 'b2' })
    expect((await s.update('b1', { status: 'active' }))?.status).toBe('active')
    expect(await s.update('nope', { status: 'active' })).toBeUndefined()
    await s.remove('b1')
    await s.remove('b2')
    expect(kv.mem.has(BACKENDS_KEY)).toBe(false)
    kv.mem.set(BACKENDS_KEY, '{not json')
    expect(await s.list()).toEqual([])
    kv.mem.set(BACKENDS_KEY, JSON.stringify([{ id: 1 }, rec]))
    expect(await s.list()).toEqual([rec])
  })
})
