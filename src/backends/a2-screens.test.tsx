/**
 * Security A2 review (t_c2fe1996) fixes on the app wiring and screens:
 *  N-2 unpair with an unusable approval key, N-6 keys wiped once a revoke is confirmed,
 *  N-14 leaving the confirm screen while 'pending' wipes the pending record and its keys.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native'
import * as dialogs from '../ui/dialog-store'

import { createSoftDeviceKey, type SoftDeviceKey } from '../testing/soft-device-key'
import { aliasFor } from '../pairing/key-api'
import { holdPairing } from '../pairing/pending'
import { parsePairingUri } from '../pairing/protocol'
import BackendDetail from '../../app/backend/[id]/index'
import Devices from '../../app/backend/[id]/devices'
import PairConfirm from '../../app/pair/confirm'
import { backendStore, confirmSelfRemoval, markRevoked } from './index'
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
  // D6a: the pairing screens pad under a FloatingHeader (useSafeAreaInsets).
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

describe('N-6: a confirmed revoke wipes the keys', () => {
  it('markRevoked deletes both keys, keeps the record as revoked', async () => {
    const rec = await pairedRecord()
    expect(mockKeys.current.entries.size).toBe(2)
    const next = await markRevoked(rec)
    expect(mockKeys.current.entries.size).toBe(0)
    expect(next).toMatchObject({ id: rec.id, status: 'revoked', approvalKey: false })
    expect(await backendStore.get(rec.id)).toMatchObject({ status: 'revoked' })
  })
})

describe('N-2: unpair after an enrolment change', () => {
  it('confirmSelfRemoval lets key_invalidated through, but not a cancel', async () => {
    const rec = await pairedRecord()
    mockKeys.current.failNextBiometric = 'key_invalidated'
    await expect(confirmSelfRemoval(rec, 'Unpair?', 'x')).resolves.toBe('bypassed')
    mockKeys.current.failNextBiometric = 'biometric_cancelled'
    await expect(confirmSelfRemoval(rec, 'Unpair?', 'x')).rejects.toMatchObject({ code: 'biometric_cancelled' })
    await expect(confirmSelfRemoval(rec, 'Unpair?', 'x')).resolves.toBe('confirmed')
  })

  it.each(['key_invalidated', 'biometric_lockout'])('backend screen: Unpair with %s revokes on the server and wipes the phone', async (code) => {
    const rec = await pairedRecord()
    mockParams.id = rec.id
    const alerts: string[] = []
    const alert = jest.spyOn(dialogs, 'showDialog').mockImplementation((title, msg, buttons) => {
      alerts.push(`${title}: ${msg}`)
      buttons?.find((b) => b.style === 'destructive')?.onPress?.()
    })
    await render(<BackendDetail />)
    mockKeys.current.failNextBiometric = code
    await fireEvent.press(await screen.findByText('Unpair this phone'))
    await waitFor(() => expect({ alerts, replaced: mockRouter.replace.mock.calls }).toEqual({ alerts: [expect.stringMatching(/^Unpair from/)], replaced: [['/']] }))
    expect(fetchMock.mock.calls.some(([url, init]) => url === `${ORIGIN}/api/plugins/hq/devices/d_self` && init.method === 'DELETE')).toBe(true)
    expect(mockKeys.current.entries.size).toBe(0)
    expect(await backendStore.get(rec.id)).toBeUndefined()
    alert.mockRestore()
  })

  it('devices screen: revoking ANOTHER device with key_invalidated is still refused', async () => {
    const rec = await pairedRecord()
    mockParams.id = rec.id
    const other = { id: 'd_other', label: 'Old phone', status: 'active', profile: '', created_at: 1, confirmed_at: 1, last_seen: null, revoked_at: null, key_fingerprint: 'x', current: false }
    fetchMock.mockImplementation(async () => reply(200, { devices: [other] }))
    const alerts: string[] = []
    const alert = jest.spyOn(dialogs, 'showDialog').mockImplementation((title, _m, buttons) => {
      alerts.push(String(title))
      buttons?.find((b) => b.style === 'destructive')?.onPress?.()
    })
    await render(<Devices />)
    mockKeys.current.failNextBiometric = 'key_invalidated'
    fetchMock.mockClear()
    await fireEvent.press(await screen.findByText('Revoke'))
    await waitFor(() => expect(alerts).toContain('Not revoked'))
    expect(fetchMock.mock.calls.some(([, init]) => init.method === 'DELETE')).toBe(false)
    expect(mockKeys.current.entries.size).toBe(2)
    alert.mockRestore()
  })
})

describe('N-14: Back while pending cleans up', () => {
  it('unmounting the confirm screen in "pending" deletes the record and both keys', async () => {
    const uri = `hq-pair:v1?b=${encodeURIComponent(ORIGIN)}&id=ABCD1234&s=${'A'.repeat(43)}`
    holdPairing(parsePairingUri(uri))
    fetchMock.mockImplementation(async (url: string) =>
      url.endsWith('/pair/redeem') ? reply(201, { device_id: 'd_new', status: 'pending', label: 'Kuda', profile: '', backend_origin: ORIGIN }) : reply(401, { error: 'pending' })
    )
    // Fake timers so the 2.5 s activation poll doesn't outlive the test.
    jest.useFakeTimers()
    const view = await render(<PairConfirm />)
    await fireEvent.press(screen.getByText('Pair with fingerprint'))
    expect(await screen.findByText('Confirm this phone on your computer')).toBeTruthy()
    expect(await backendStore.list()).toHaveLength(1)
    expect(mockKeys.current.entries.size).toBe(2)

    // Android Back pops the screen.
    await act(async () => {
      view.unmount()
    })
    await waitFor(async () => expect(await backendStore.list()).toHaveLength(0))
    expect(mockKeys.current.entries.size).toBe(0)
    // The poll wakes up, sees the screen is gone, and stops without touching anything.
    await act(async () => {
      await jest.runOnlyPendingTimersAsync()
    })
    expect(await backendStore.list()).toHaveLength(0)
    jest.useRealTimers()
  })
})
