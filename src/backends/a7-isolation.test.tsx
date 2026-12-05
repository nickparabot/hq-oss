/**
 * A7 credential isolation (task scope; SR-19, SR-24, Security A3 B-3 parity): each backend has its
 * own device keys, drafts and caches. Forgetting ONE backend, by any path, wipes only that backend
 * and closes only its socket. Paths, as in A3:
 *  1. Remove (Unpair on the backend screen)
 *  2. Self-revoke (Devices → Revoke this phone)
 *  3. Server revoke (close 4403 → markRevoked: keys and caches wiped, record kept as revoked)
 * In every case the OTHER backend's keys, drafts, registry entry, Board cache, selection and socket
 * are untouched.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native'
import * as dialogs from '../ui/dialog-store'

import BackendDetail from '../../app/backend/[id]/index'
import Devices from '../../app/backend/[id]/devices'
import { boardCache } from '../board/store'
import { SocketPool, type PoolEntry } from '../chat/pool'
import { aliasFor } from '../pairing/key-api'
import { createSoftDeviceKey, type SoftDeviceKey } from '../testing/soft-device-key'
import { backendStore, clientFor, drafts, forgetBackend, markRevoked, onBackendRemoved, registry, selection } from './index'
import type { BackendRecord } from './store'

const mockKeys: { current: SoftDeviceKey } = { current: createSoftDeviceKey() }
const mockRouter = { replace: jest.fn(), push: jest.fn(), back: jest.fn() }
const mockParams: { id?: string } = {}

jest.mock('../platform/device-key', () => {
  const actual = jest.requireActual('../pairing/key-api')
  const proxy = new Proxy({}, { get: (_t, prop: string) => (mockKeys.current as unknown as Record<string, unknown>)[prop] })
  return { ...actual, hardwareDeviceKey: proxy }
})
jest.mock('react-native-safe-area-context', () => {
  const { View } = jest.requireActual('react-native')
  return { SafeAreaView: View, useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }
})
jest.mock('expo-router', () => {
  const { useEffect } = jest.requireActual('react')
  return {
    get router() {
      return mockRouter
    },
    useLocalSearchParams: () => mockParams,
    useFocusEffect: (cb: () => void) => useEffect(cb, [cb])
  }
})
jest.mock('expo-secure-store', () => {
  const mem = new Map<string, string>()
  return {
    __mem: mem,
    getItemAsync: async (k: string) => mem.get(k) ?? null,
    setItemAsync: async (k: string, v: string) => void mem.set(k, v),
    deleteItemAsync: async (k: string) => void mem.delete(k)
  }
})

// eslint-disable-next-line @typescript-eslint/no-require-imports
const secureMem = (): Map<string, string> => require('expo-secure-store').__mem

async function paired(origin: string, deviceId: string): Promise<BackendRecord> {
  const keys = mockKeys.current
  const id = keys.randomBytes(12)
  await keys.generateKey(aliasFor('transport', id), 'transport')
  await keys.generateKey(aliasFor('approval', id), 'approval')
  const rec: BackendRecord = {
    id,
    origin,
    deviceId,
    label: 'Kuda S26',
    name: 'Kuda S26',
    profile: '',
    status: 'active',
    pairedAt: Date.now(),
    fingerprint: 'aaaa:bbbb:cccc:dddd',
    securityLevel: 'tee',
    approvalKey: true
  }
  await backendStore.put(rec)
  return rec
}

/** Give a backend something in every per-backend store. */
async function fill(rec: BackendRecord): Promise<void> {
  await drafts.set(rec.id, 'stored-1', `draft for ${rec.origin}`)
  registry.patch(rec.id, { reach: 'connected', waiting: 3, kanban: true, profiles: ['default'] })
  boardCache.update(rec.id, boardCache.epoch(rec.id), (cur) => ({
    ...cur,
    boards: { value: [{ slug: 'default', name: 'Default', current: true, total: 1, counts: {} }], at: 1 },
    selected: 'default'
  }))
}

function reply(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, headers: { get: () => null }, text: async () => JSON.stringify(body) }
}

function keyAliases(rec: BackendRecord): string[] {
  return [aliasFor('transport', rec.id), aliasFor('approval', rec.id)].filter((a) => mockKeys.current.entries.has(a))
}

async function expectIntact(rec: BackendRecord): Promise<void> {
  expect(keyAliases(rec)).toHaveLength(2)
  expect(await drafts.get(rec.id, 'stored-1')).toBe(`draft for ${rec.origin}`)
  expect(registry.get(rec.id)).toMatchObject({ waiting: 3, kanban: true, profiles: ['default'] })
  expect(boardCache.get(rec.id).selected).toBe('default')
  expect(await backendStore.get(rec.id)).toMatchObject({ status: 'active' })
}

async function expectWiped(rec: BackendRecord): Promise<void> {
  expect(keyAliases(rec)).toEqual([])
  expect(await drafts.get(rec.id, 'stored-1')).toBe('')
  expect([...secureMem().keys()].filter((k) => k.startsWith(`hq.draft.v1.${rec.id}.`))).toEqual([])
  expect(registry.snapshot().has(rec.id)).toBe(false)
  expect(boardCache.has(rec.id)).toBe(false)
}

/** The runtime's wiring (src/chat/runtime.ts): onBackendRemoved → pool.close(id). */
function socketPool(a: BackendRecord, b: BackendRecord) {
  const pool = new SocketPool<PoolEntry & { closed: boolean }>()
  const entry = (id: string, streaming: boolean) => {
    const e = { backendId: id, closed: false, streaming: () => streaming, watch: () => () => undefined, dispose: () => void (e.closed = true) }
    return e
  }
  const ea = pool.acquire(a.id, () => entry(a.id, true))
  const eb = pool.acquire(b.id, () => entry(b.id, false))
  // a is still streaming a turn, so both sockets are open (AC-9 cap 2).
  expect(pool.all().map((e) => e.backendId)).toEqual([b.id, a.id])
  const off = onBackendRemoved((id) => pool.close(id))
  return { pool, ea, eb, off }
}

let fetchMock: jest.Mock
let A: BackendRecord
let B: BackendRecord
beforeEach(async () => {
  mockKeys.current = createSoftDeviceKey()
  mockRouter.replace.mockReset()
  for (const r of await backendStore.list()) await forgetBackend(r)
  fetchMock = jest.fn(async () => reply(200, {}))
  globalThis.fetch = fetchMock as unknown as typeof fetch
  A = await paired('https://a.example', 'd_a')
  B = await paired('https://b.example', 'd_b')
  await fill(A)
  await fill(B)
  selection.set(A.id)
})

describe('A7: forgetting one backend wipes only that backend', () => {
  it('1. Remove (Unpair): A is wiped and its socket closed; B keeps keys, drafts, caches and socket', async () => {
    const { ea, eb, off } = socketPool(A, B)
    mockParams.id = A.id
    const alert = jest.spyOn(dialogs, 'showDialog').mockImplementation((_t, _m, buttons) => {
      buttons?.find((x) => x.style === 'destructive')?.onPress?.()
    })
    await render(<BackendDetail />)
    await fireEvent.press(await screen.findByText('Unpair this phone'))
    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalledWith('/'))
    // The server revoke went to A's origin for A's device only.
    const deletes = fetchMock.mock.calls.filter(([, init]) => init.method === 'DELETE').map(([url]) => url)
    expect(deletes).toEqual(['https://a.example/api/plugins/hq/devices/d_a'])
    await expectWiped(A)
    expect(await backendStore.get(A.id)).toBeUndefined()
    expect(selection.current()).toBe('')
    expect(ea.closed).toBe(true)
    expect(eb.closed).toBe(false)
    await expectIntact(B)
    off()
    alert.mockRestore()
  })

  it('2. Self-revoke from Devices: same, A only', async () => {
    const { ea, eb, off } = socketPool(A, B)
    mockParams.id = A.id
    const me = { id: 'd_a', label: 'Kuda S26', status: 'active', profile: '', created_at: 1, confirmed_at: 1, last_seen: null, revoked_at: null, key_fingerprint: 'x', current: true }
    fetchMock.mockImplementation(async (url: string) => reply(200, url.startsWith('https://a.example') ? { devices: [me] } : {}))
    const alert = jest.spyOn(dialogs, 'showDialog').mockImplementation((_t, _m, buttons) => {
      buttons?.find((x) => x.style === 'destructive')?.onPress?.()
    })
    await render(<Devices />)
    await fireEvent.press(await screen.findByText('Revoke this phone'))
    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalledWith('/'))
    await expectWiped(A)
    expect(await backendStore.get(A.id)).toBeUndefined()
    expect(ea.closed).toBe(true)
    expect(eb.closed).toBe(false)
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('https://b.example'))).toBe(false)
    await expectIntact(B)
    off()
    alert.mockRestore()
  })

  it('3. Server revoke (close 4403): A\'s keys and caches go, its record stays as revoked; B untouched', async () => {
    const { ea, eb, off } = socketPool(A, B)
    await markRevoked(A)
    await expectWiped(A)
    expect(await backendStore.get(A.id)).toMatchObject({ status: 'revoked', approvalKey: false })
    // The revoked socket is already closed by the server; the pool closes nothing else.
    expect(ea.closed).toBe(false)
    expect(eb.closed).toBe(false)
    await expectIntact(B)
    off()
  })

  it('a refresh or board load that was in flight when A was forgotten cannot bring A\'s data back', async () => {
    const epoch = boardCache.epoch(A.id)
    await forgetBackend(A)
    boardCache.update(A.id, epoch, (cur) => ({ ...cur, selected: 'late' }))
    expect(boardCache.has(A.id)).toBe(false)
    await expectIntact(B)
  })

  it('each backend signs with its own key: a token for B never uses A\'s key', async () => {
    const sign = jest.spyOn(mockKeys.current, 'sign')
    await clientFor(B).token()
    expect(sign.mock.calls.map(([alias]) => alias)).toEqual([aliasFor('transport', B.id)])
  })
})
