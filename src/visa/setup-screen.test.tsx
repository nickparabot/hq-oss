/**
 * "Set up this phone" through Muchiround Visa (A-V2): the screen's phases with the real flow
 * (src/visa/pair.ts), software keys, a fake connector and a fake Visa client.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native'

import { VisaSetup } from '../../app/visa/setup'
import { forgetBackend } from '../backends'
import { BackendStore } from '../backends/store'
import { createSoftDeviceKey, type SoftDeviceKey } from '../testing/soft-device-key'
import type { Business } from './businesses'
import { VisaError } from './errors'
import type { VisaPairClient, VisaPairDeps } from './pair'

/** Spec §4.H / AC-FO-10: split so the forbidden-string grep over the source tree stays empty. */
const PHANTOM_STRINGS = ['will ' + 'call you', 'When they call or send ' + 'a voice note', 'read them ' + 'this code']

const mockKeys: { current: SoftDeviceKey } = { current: createSoftDeviceKey() }
const mockRouter = { replace: jest.fn(), push: jest.fn(), back: jest.fn() }
const mockWait = jest.fn(async (..._a: unknown[]) => 'active')

jest.mock('../platform/device-key', () => {
  const actual = jest.requireActual('../pairing/key-api')
  const proxy = new Proxy({}, { get: (_t, prop: string) => (mockKeys.current as unknown as Record<string, unknown>)[prop] })
  return { ...actual, hardwareDeviceKey: proxy }
})
jest.mock('../backends/client', () => ({ ...jest.requireActual('../backends/client'), waitForActivation: (...a: unknown[]) => mockWait(...a) }))
// Watch the wipe as well as performing it: the record goes through forgetBackend (record + keys).
jest.mock('../backends', () => {
  const actual = jest.requireActual('../backends')
  return { ...actual, forgetBackend: jest.fn(actual.forgetBackend) }
})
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
  ;(forgetBackend as unknown as jest.Mock).mockClear()
  mockWait.mockReset()
  mockWait.mockImplementation(async () => 'active')
  Object.values(mockRouter).forEach((f) => f.mockReset())
})

describe('Set up this phone (Visa, A-V2)', () => {
  it('owner: review copy, then the honest "Muchiround is approving" screen, then set up', async () => {
    let release: (v: string) => void = () => undefined
    mockWait.mockImplementation(() => new Promise((r) => (release = r)))
    const t = deps()
    await render(<VisaSetup business={OWNER} deps={t.d} />)
    expect(screen.getByText("Ayanda's Mobile Salon")).toBeTruthy()
    expect(screen.getByText("This phone will be able to do anything you can do on Ayanda's Mobile Salon.")).toBeTruthy()
    await tapSetUp()
    expect(t.visa.checkMembership).toHaveBeenCalledWith('org1')
    expect(t.keys.prompts).toHaveLength(1)
    // Spec 4.F (legacy approver:"ops"): honest copy, no call promised, live countdown.
    expect(screen.getByText('Muchiround is approving this phone')).toBeTruthy()
    expect(screen.getByText("Someone at Muchiround is checking this phone before it joins Ayanda's Mobile Salon. It usually takes a few minutes.")).toBeTruthy()
    expect(screen.getByText('If you contact us, give us this code.')).toBeTruthy()
    expect(screen.getByText(/about 30 minutes left/)).toBeTruthy()
    // AC-FO-10: no phantom-call promise survives (see PHANTOM_STRINGS at the top of the file).
    for (const phrase of PHANTOM_STRINGS) expect(screen.queryByText(new RegExp(phrase))).toBeNull()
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
    expect(screen.getByText('Muchiround is approving this phone')).toBeTruthy()
  })

  it('a window that passes unconfirmed lands on "This request expired" and deletes the record and keys', async () => {
    // The poll never answers: the countdown in the screen is what ends this (AC-FO-8).
    mockWait.mockImplementation(() => new Promise(() => undefined))
    const t = deps({ created: { approver: 'owner', pending_until: Math.floor(Date.now() / 1000) + 5 } })
    await render(<VisaSetup business={OWNER} deps={t.d} />)
    await tapSetUp()
    expect(screen.getByText('Waiting for the owner of Ayanda\'s Mobile Salon to approve')).toBeTruthy()
    expect(screen.getByText(/less than a minute left/)).toBeTruthy()
    await waitFor(() => expect(screen.getByText('This request expired')).toBeTruthy(), { timeout: 15000 })
    expect(screen.getByText('Nobody approved this phone in time, so the request was closed and this phone wasn\'t set up. Nothing was kept.')).toBeTruthy()
    expect(screen.getByText('Start again')).toBeTruthy()
    expect(screen.queryByText(/contact Kudapara/)).toBeNull()
    // Record and both keys are gone, not left behind as a stale pending request.
    expect(t.keys.entries.size).toBe(0)
    expect(forgetBackend).toHaveBeenCalledTimes(1)
    expect(forgetBackend).toHaveBeenCalledWith(expect.objectContaining({ status: 'pending', visaOrg: 'org1' }))
  }, 20_000)

  it('a recovery at its deadline keeps the record and keys and offers Check now, not an expiry', async () => {
    // The 72 h are already up when the screen opens (the app was closed across the deadline).
    mockWait.mockImplementation(() => new Promise(() => undefined))
    const t = deps({ created: { approver: 'recovery', pending_until: Math.floor(Date.now() / 1000) - 10 } })
    await render(<VisaSetup business={OWNER} deps={t.d} />)
    await tapSetUp()
    await waitFor(() =>
      expect(screen.getByText('The 72 hours are up. Tap Check now to finish becoming the owner phone.')).toBeTruthy()
    )
    // Record and keys stay (only an expiry wipes them).
    expect(forgetBackend).not.toHaveBeenCalled()
    expect(t.keys.entries.size).toBeGreaterThan(0)
    expect(screen.getByText('Check now')).toBeTruthy()
    expect(screen.queryByText('This request expired')).toBeNull()
    expect(screen.queryByText(/Nothing was kept/)).toBeNull()
    expect(screen.queryByText('Start again')).toBeNull()
    // No poll ran for a recovery: the check is on demand.
    expect(mockWait).not.toHaveBeenCalled()
  })

  it('a poll that times out ends on the same named expiry, not the generic failure', async () => {
    mockWait.mockImplementation(async () => 'timeout')
    const t = deps()
    await render(<VisaSetup business={OWNER} deps={t.d} />)
    await tapSetUp()
    await waitFor(() => expect(screen.getByText('This request expired')).toBeTruthy())
    expect(screen.getByText('If you still need this phone, start again. The owner needs to be ready to approve when you do.')).toBeTruthy()
    // The generic failure copy is gone too (§4.H), split so the source grep stays empty.
    expect(screen.queryByText(new RegExp("This phone wasn't confirmed. Try again, or " + 'contact Kudapara.'))).toBeNull()
    expect(t.keys.entries.size).toBe(0)
    expect(forgetBackend).toHaveBeenCalledWith(expect.objectContaining({ status: 'pending' }))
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
