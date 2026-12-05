/**
 * Security A3 review (t_934e7f05) B-3: every way a backend leaves this phone wipes its drafts.
 * Self-revoke from Devices, Unpair and forgetBackend close the live chat socket and wipe the
 * drafts; a confirmed revoke (markRevoked) wipes the drafts and keeps the record as revoked.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native'
import * as dialogs from '../ui/dialog-store'

import { createSoftDeviceKey, type SoftDeviceKey } from '../testing/soft-device-key'
import { aliasFor } from '../pairing/key-api'
import { draftKey } from '../chat/drafts'
import Devices from '../../app/backend/[id]/devices'
import { backendStore, drafts, forgetBackend, markRevoked, onBackendRemoved } from './index'
import type { BackendRecord } from './store'

const mockKeys: { current: SoftDeviceKey } = { current: createSoftDeviceKey() }
const mockRouter = { replace: jest.fn(), push: jest.fn() }
const mockParams: { id?: string } = {}

jest.mock('../platform/device-key', () => {
  const actual = jest.requireActual('../pairing/key-api')
  const proxy = new Proxy({}, { get: (_t, prop: string) => (mockKeys.current as unknown as Record<string, unknown>)[prop] })
  return { ...actual, hardwareDeviceKey: proxy }
})
jest.mock('react-native-safe-area-context', () => {
  const { View } = jest.requireActual('react-native')
  // D6b: the screen pads under a FloatingHeader (useSafeAreaInsets).
  return { SafeAreaView: View, useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }
})
jest.mock('expo-router', () => {
  const { useEffect } = jest.requireActual('react')
  return {
    // A getter: the factory runs during the hoisted imports, before mockRouter is initialised.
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


const ORIGIN = 'https://hq-dev.ourhost.example'

async function pairedRecord(over: Partial<BackendRecord> = {}): Promise<BackendRecord> {
  const keys = mockKeys.current
  const id = keys.randomBytes(12)
  await keys.generateKey(aliasFor('transport', id), 'transport')
  await keys.generateKey(aliasFor('approval', id), 'approval')
  const rec: BackendRecord = {
    id,
    origin: ORIGIN,
    deviceId: 'd_self',
    label: 'Kuda S26',
    name: 'Kuda S26',
    profile: '',
    status: 'active',
    pairedAt: 1,
    fingerprint: 'aaaa:bbbb:cccc:dddd',
    securityLevel: 'tee',
    approvalKey: true,
    ...over
  }
  await backendStore.put(rec)
  return rec
}

function reply(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, headers: { get: () => null }, text: async () => JSON.stringify(body) }
}

let fetchMock: jest.Mock
beforeEach(async () => {
  mockKeys.current = createSoftDeviceKey()
  mockRouter.replace.mockReset()
  for (const r of await backendStore.list()) await backendStore.remove(r.id)
  fetchMock = jest.fn(async () => reply(200, {}))
  globalThis.fetch = fetchMock as unknown as typeof fetch
})


// eslint-disable-next-line @typescript-eslint/no-require-imports
const secureMem = (): Map<string, string> => require('expo-secure-store').__mem

function draftKeysFor(id: string): string[] {
  return [...secureMem().keys()].filter((k) => k.startsWith(`hq.draft.v1.${id}.`))
}

describe('B-3: drafts are wiped on every removal path', () => {
  it('self-revoke from Devices wipes the drafts, closes the live socket and forgets the backend', async () => {
    const rec = await pairedRecord()
    mockParams.id = rec.id
    await drafts.set(rec.id, 'stored-1', 'unsent secret plan')
    await drafts.set(rec.id, 'new-default', 'another draft')
    expect(draftKeysFor(rec.id).length).toBeGreaterThan(0)
    const closed: string[] = []
    const off = onBackendRemoved((id) => closed.push(id))
    const me = { id: 'd_self', label: 'Kuda S26', status: 'active', profile: '', created_at: 1, confirmed_at: 1, last_seen: null, revoked_at: null, key_fingerprint: 'x', current: true }
    fetchMock.mockImplementation(async () => reply(200, { devices: [me] }))
    const alert = jest.spyOn(dialogs, 'showDialog').mockImplementation((_t, _m, buttons) => {
      buttons?.find((b) => b.style === 'destructive')?.onPress?.()
    })
    await render(<Devices />)
    await fireEvent.press(await screen.findByText('Revoke this phone'))
    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalledWith('/'))
    expect(fetchMock.mock.calls.some(([url, init]) => url === `${ORIGIN}/api/plugins/hq/devices/d_self` && init.method === 'DELETE')).toBe(true)
    expect(draftKeysFor(rec.id)).toEqual([])
    expect(await drafts.get(rec.id, 'stored-1')).toBe('')
    expect(closed).toEqual([rec.id])
    expect(mockKeys.current.entries.size).toBe(0)
    expect(await backendStore.get(rec.id)).toBeUndefined()
    off()
    alert.mockRestore()
  })

  it('forgetBackend wipes only that backend\'s drafts, and a late debounced save cannot bring them back (N-7)', async () => {
    const a = await pairedRecord()
    const b = await pairedRecord()
    await drafts.set(a.id, 's', 'gone')
    await drafts.set(b.id, 's', 'kept')
    await forgetBackend(a)
    expect(draftKeysFor(a.id)).toEqual([])
    expect(await drafts.get(b.id, 's')).toBe('kept')
    await drafts.set(a.id, 's', 'typed 300 ms before Unpair')
    expect(secureMem().has(draftKey(a.id, 's'))).toBe(false)
  })

  it('markRevoked (close 4403) wipes the drafts, keeps the record, and leaves the socket to its final state', async () => {
    const rec = await pairedRecord()
    await drafts.set(rec.id, 's', 'unsent')
    const closed: string[] = []
    const off = onBackendRemoved((id) => closed.push(id))
    await markRevoked(rec)
    expect(draftKeysFor(rec.id)).toEqual([])
    expect(closed).toEqual([])
    expect(await backendStore.get(rec.id)).toMatchObject({ status: 'revoked' })
    off()
  })
})
