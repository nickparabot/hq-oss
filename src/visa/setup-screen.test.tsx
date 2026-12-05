/**
 * "Set up this phone" through Muchiround Visa (A-V2): the screen's phases with the real flow
 * (src/visa/pair.ts), software keys, a fake connector and a fake Visa client.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native'

import { VisaSetup } from '../../app/visa/setup'
import { BackendStore } from '../backends/store'
import { createSoftDeviceKey, type SoftDeviceKey } from '../testing/soft-device-key'
import type { Business } from './businesses'
import { VisaError } from './errors'
import type { VisaPairClient, VisaPairDeps } from './pair'

const mockKeys: { current: SoftDeviceKey } = { current: createSoftDeviceKey() }
const mockRouter = { replace: jest.fn(), push: jest.fn(), back: jest.fn() }
const mockWait = jest.fn(async (..._a: unknown[]) => 'active')

jest.mock('../platform/device-key', () => {
  const actual = jest.requireActual('../pairing/key-api')
  const proxy = new Proxy({}, { get: (_t, prop: string) => (mockKeys.current as unknown as Record<string, unknown>)[prop] })
  return { ...actual, hardwareDeviceKey: proxy }
})
jest.mock('../backends/client', () => ({ ...jest.requireActual('../backends/client'), waitForActivation: (...a: unknown[]) => mockWait(...a) }))
jest.mock('react-native-safe-area-context', () => {
  const { View } = jest.requireActual('react-native')
  return { SafeAreaView: View }
})
jest.mock('expo-router', () => ({
  get router() {
    return mockRouter
  },
  useLocalSearchParams: () => ({})
}))
jest.mock('expo-secure-store', () => {
  const mem = new Map<string, string>()
  return {
    __mem: mem,
    WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6,
    getItemAsync: async (k: string) => mem.get(k) ?? null,
    setItemAsync: async (k: string, v: string) => void mem.set(k, v),
    deleteItemAsync: async (k: string) => void mem.delete(k)
  }
})

const ORIGIN = 'https://hq-test.ourco.example'
const OWNER: Business = { orgId: 'org1', name: "Ayanda's Mobile Salon", origin: ORIGIN, host: 'hq-test.ourco.example', role: 'owner' }
const VIEWER: Business = { ...OWNER, role: 'viewer' }

function reply(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, headers: { get: () => null }, text: async () => JSON.stringify(body) }
}

function deps(opts: { visa?: Partial<VisaPairClient>; created?: Record<string, unknown> } = {}) {
  const keys = createSoftDeviceKey()
  mockKeys.current = keys
  const mem = new Map<string, string>()
  const store = new BackendStore({ getItemAsync: async (k) => mem.get(k) ?? null, setItemAsync: async (k, v) => void mem.set(k, v), deleteItemAsync: async (k) => void mem.delete(k) })
  const visa: VisaPairClient = {
    signIn: jest.fn(async () => ({ idToken: 'id.tok.en', identity: { sub: 'u', authTime: 1, organizations: [], organizationRoles: [] } })),
    tenantToken: jest.fn(async () => ({ token: 'ten.ant.tok', claims: { sub: 'u' } as never })),
    checkMembership: jest.fn(async () => undefined),
    ...opts.visa
  }
  const now = Math.floor(Date.now() / 1000)
  const fetch = jest.fn(async (url: string) =>
    url.endsWith('/challenge')
      ? reply(201, { challenge: 'c'.repeat(43) })
      : reply(201, { device_id: 'd_abcdefabcdef', status: 'pending', label: 'Phone', role: 'owner', approver: 'ops', pending_until: now + 1800, backend_origin: ORIGIN, ...opts.created })
  )
  const d: VisaPairDeps & { store: BackendStore } = { keys, fetch, store, visa }
  return { d, keys, visa, fetch, mem }
}

async function tapSetUp() {
  await act(async () => {
    fireEvent.press(screen.getByText('Set up this phone'))
  })
}

beforeEach(() => {
  mockWait.mockReset()
  mockWait.mockImplementation(async () => 'active')
  Object.values(mockRouter).forEach((f) => f.mockReset())
})

describe('Set up this phone (Visa, A-V2)', () => {
  it('owner: review copy, then "Muchiround will call you", then set up', async () => {
    let release: (v: string) => void = () => undefined
    mockWait.mockImplementation(() => new Promise((r) => (release = r)))
    const t = deps()
    await render(<VisaSetup business={OWNER} deps={t.d} />)
    expect(screen.getByText("Ayanda's Mobile Salon")).toBeTruthy()
    expect(screen.getByText("This phone will be able to do anything you can do on Ayanda's Mobile Salon.")).toBeTruthy()
    await tapSetUp()
    expect(t.visa.checkMembership).toHaveBeenCalledWith('org1')
    expect(t.keys.prompts).toHaveLength(1)
    expect(screen.getByText('Muchiround will call you to confirm this phone')).toBeTruthy()
    expect(screen.getByTestId('pair-code').props.children).toMatch(/^[A-Za-z0-9_-]{4}( [A-Za-z0-9_-]{4}){3}$/)
    expect(mockWait.mock.calls[0][1]).toMatchObject({ intervalMs: 3000 })
    const timeout = (mockWait.mock.calls[0][1] as { timeoutMs: number }).timeoutMs
    expect(timeout).toBeGreaterThan(29 * 60_000)
    expect(timeout).toBeLessThanOrEqual(30 * 60_000)
    await act(async () => release('active'))
    await waitFor(() => expect(screen.getByText(/is set up$/)).toBeTruthy())
    const stored = JSON.parse([...t.mem.values()][0])
    expect(stored[0]).toMatchObject({ status: 'active', role: 'owner', business: "Ayanda's Mobile Salon" })
  })

  it('viewer: "Waiting for the owner … to approve", review says View only', async () => {
    mockWait.mockImplementation(() => new Promise(() => undefined))
    const t = deps({ created: { role: 'viewer', approver: 'owner', pending_until: Math.floor(Date.now() / 1000) + 600 } })
    await render(<VisaSetup business={VIEWER} deps={t.d} />)
    expect(screen.getByText(/View only: you'll be able to read/)).toBeTruthy()
    await tapSetUp()
    expect(screen.getByText("Waiting for the owner of Ayanda's Mobile Salon to approve")).toBeTruthy()
    expect(screen.getByText(/Muchiround can't approve it for them/)).toBeTruthy()
  })

  it('org MFA 403 shows "Set up two-step sign-in" before any key exists; Set it up re-runs sign-in', async () => {
    let mfa = true
    const t = deps({
      visa: {
        checkMembership: jest.fn(async () => {
          if (mfa) throw new VisaError('mfa_required')
        })
      }
    })
    mockWait.mockImplementation(() => new Promise(() => undefined))
    await render(<VisaSetup business={OWNER} deps={t.d} />)
    await tapSetUp()
    expect(screen.getByText('Set up two-step sign-in')).toBeTruthy()
    expect(screen.getByText("Your account needs two-step protection before you can use Ayanda's Mobile Salon.")).toBeTruthy()
    expect(t.keys.entries.size).toBe(0)
    expect(t.keys.prompts).toHaveLength(0)
    expect(t.fetch).not.toHaveBeenCalled()
    mfa = false
    await act(async () => {
      fireEvent.press(screen.getByText('Set it up'))
    })
    // One sign-in to enrol, one bound to the new key.
    expect(t.visa.signIn).toHaveBeenCalledTimes(2)
    expect(screen.getByText('Muchiround will call you to confirm this phone')).toBeTruthy()
  })

  it('a window that passes unconfirmed deletes the record and keys', async () => {
    mockWait.mockImplementation(async () => 'timeout')
    const t = deps()
    await render(<VisaSetup business={OWNER} deps={t.d} />)
    await tapSetUp()
    await waitFor(() => expect(screen.getByText("This phone wasn't confirmed. Try again, or contact Kudapara.")).toBeTruthy())
    expect(t.keys.entries.size).toBe(0)
  })

  it('a tenant that needs an update ends on the failed screen', async () => {
    const t = deps()
    t.fetch.mockImplementation(async () => reply(404, { error: 'visa_disabled' }))
    await render(<VisaSetup business={OWNER} deps={t.d} />)
    await tapSetUp()
    expect(screen.getByText("Ayanda's Mobile Salon needs an update before this phone can join. Muchiround has been told.")).toBeTruthy()
    expect(screen.getByText('Try again')).toBeTruthy()
    expect(t.keys.entries.size).toBe(0)
  })

  it('cancelling the Visa page goes back to the review quietly', async () => {
    const t = deps({ visa: { signIn: jest.fn(async () => Promise.reject(new VisaError('cancelled'))) } })
    await render(<VisaSetup business={OWNER} deps={t.d} />)
    await tapSetUp()
    expect(screen.getByText('Set up this phone')).toBeTruthy()
    expect(screen.queryByText(/Couldn't|Can't/)).toBeNull()
    expect(t.keys.entries.size).toBe(0)
  })
})
