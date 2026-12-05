/**
 * The real wiring behind Settings > "Delete my data": every paired backend gets the same
 * server-side revoke "Unpair this phone" sends, then the full local wipe, then the account page.
 */
import { Linking } from 'react-native'

import { createSoftDeviceKey, type SoftDeviceKey } from '../testing/soft-device-key'
import { aliasFor } from '../pairing/key-api'
import { ACCOUNT_DELETION_URL, deleteMyData, deleteMyDataMessage } from './delete-my-data'
import { deviceDeletion, removeBackendAndData } from './delete-my-data-device'
import { backendStore } from '../backends'
import type { BackendRecord } from '../backends/store'

const mockKeys: { current: SoftDeviceKey } = { current: createSoftDeviceKey() }

jest.mock('../platform/device-key', () => {
  const actual = jest.requireActual('../pairing/key-api')
  const proxy = new Proxy({}, { get: (_t, prop: string) => (mockKeys.current as unknown as Record<string, unknown>)[prop] })
  return { ...actual, hardwareDeviceKey: proxy }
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
    deviceId: `d_${id}`,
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
let openURL: jest.SpyInstance

beforeEach(async () => {
  mockKeys.current = createSoftDeviceKey()
  for (const r of await backendStore.list()) await backendStore.remove(r.id)
  fetchMock = jest.fn(async () => reply(200, {}))
  globalThis.fetch = fetchMock as unknown as typeof fetch
  openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined)
})

afterEach(() => openURL.mockRestore())

const deleteCalls = () =>
  fetchMock.mock.calls.filter(([, init]) => (init as { method?: string } | undefined)?.method === 'DELETE').map(([url]) => url as string)

describe('Delete my data: the device wiring', () => {
  it('revokes each device at its own backend, wipes the phone, then opens the account page', async () => {
    const a = await pairedRecord()
    const b = await pairedRecord({ deviceId: 'd_second' })
    const result = await deleteMyData(deviceDeletion)

    expect(deleteCalls().sort()).toEqual([`${ORIGIN}/api/plugins/hq/devices/${a.deviceId}`, `${ORIGIN}/api/plugins/hq/devices/${b.deviceId}`].sort())
    expect(await backendStore.list()).toEqual([])
    expect(mockKeys.current.entries.size).toBe(0)
    expect(openURL).toHaveBeenCalledWith(ACCOUNT_DELETION_URL)
    expect(result).toMatchObject({ paired: 2, removed: 2, unrevoked: 0, accountPageOpened: true })
  })

  it('an unreachable backend is still wiped here, reported as unrevoked, and the page still opens', async () => {
    const a = await pairedRecord()
    const b = await pairedRecord({ deviceId: 'd_second' })
    fetchMock.mockImplementation(async (url: string) => (url.endsWith(b.deviceId) ? reply(503, { error: 'unavailable' }) : reply(200, {})))
    const result = await deleteMyData(deviceDeletion)

    expect(await backendStore.get(a.id)).toBeUndefined()
    expect(await backendStore.get(b.id)).toBeUndefined()
    expect(result).toMatchObject({ paired: 2, removed: 2, unrevoked: 1, accountPageOpened: true })
    expect(deleteMyDataMessage(result)).toContain("one backend didn't confirm the revoke")
    expect(openURL).toHaveBeenCalledWith(ACCOUNT_DELETION_URL)
  })

  it('a backend that already revoked this phone is not asked twice, but its record and data go', async () => {
    const rec = await pairedRecord({ status: 'revoked', approvalKey: false })
    const outcome = await removeBackendAndData(rec)
    expect(outcome).toEqual({ revoked: true })
    expect(deleteCalls()).toEqual([])
    expect(await backendStore.get(rec.id)).toBeUndefined()
  })

  it('a browser that cannot open the page does not undo the deletion', async () => {
    const rec = await pairedRecord()
    openURL.mockRejectedValue(new Error('no browser'))
    const result = await deleteMyData(deviceDeletion)
    expect(await backendStore.get(rec.id)).toBeUndefined()
    expect(result).toMatchObject({ paired: 1, removed: 1, accountPageOpened: false })
  })
})
