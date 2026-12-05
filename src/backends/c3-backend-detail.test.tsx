/**
 * C3 on the backend detail screen: the AC-14 notice, the Integrations card (on/off, repo and app
 * names only) and the gateway contract fact (AC-63).
 */
import { render, screen } from '@testing-library/react-native'

import { createSoftDeviceKey, type SoftDeviceKey } from '../testing/soft-device-key'
import { aliasFor } from '../pairing/key-api'
import BackendDetail from '../../app/backend/[id]/index'
import { clearCompatCache } from '../ui/compat-gate'
import { backendStore } from './index'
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
  clearCompatCache()
  for (const r of await backendStore.list()) await backendStore.remove(r.id)
  fetchMock = jest.fn(async () => reply(200, {}))
  globalThis.fetch = fetchMock as unknown as typeof fetch
})


const CAPS_URL = `${ORIGIN}/api/plugins/hq/capabilities`

function serve(caps: Record<string, unknown>) {
  fetchMock.mockImplementation(async (url: string) => (url === CAPS_URL ? reply(200, caps) : reply(200, {})))
}

const ON = {
  hermes: { version: '0.23.2', supported_range: '>=0.23.2,<0.24', in_range: true },
  integrations: {
    github: { enabled: true, repos: ['example-org/hq', 'https://evil.example/x', 'example-org/zim-platform'] },
    deploy: { enabled: true, provider: 'coolify', apps: [{ name: 'zim-web', environment: 'production' }, { name: '/etc/passwd', environment: 'x' }] },
    read_only: true
  },
  contract: { pinned_tag: 'v2026.10.22', backend: { available: true, match: true, drift: [] } }
}

async function open(caps: Record<string, unknown>) {
  const rec = await pairedRecord()
  mockParams.id = rec.id
  serve(caps)
  await render(<BackendDetail />)
  return rec
}

describe('backend detail: Integrations card', () => {
  it('shows on/off and names, and drops anything that is not a repo or app name', async () => {
    await open(ON)
    expect(await screen.findByText('Integrations')).toBeTruthy()
    expect(screen.getByLabelText('GitHub pull requests: On')).toBeTruthy()
    expect(screen.getByLabelText('Repos: example-org/hq, example-org/zim-platform')).toBeTruthy()
    expect(screen.getByLabelText('Deploys: On, Coolify')).toBeTruthy()
    expect(screen.getByLabelText('Apps: zim-web (production)')).toBeTruthy()
    expect(screen.queryByText(/evil|passwd/)).toBeNull()
    expect(screen.getByText(/HQ never merges or deploys itself/)).toBeTruthy()
    expect(screen.getByLabelText('Gateway contract: Matches (pinned v2026.10.22)')).toBeTruthy()
    expect(screen.queryByText(/HQ needs/)).toBeNull()
  })

  it('both off: says how the operator turns them on, no name rows', async () => {
    await open({
      ...ON,
      integrations: { github: { enabled: false, repos: [] }, deploy: { enabled: false, provider: null, apps: [] }, read_only: true }
    })
    expect(await screen.findByLabelText('GitHub pull requests: Off')).toBeTruthy()
    expect(screen.getByLabelText('Deploys: Off')).toBeTruthy()
    expect(screen.queryByLabelText(/^Repos:/)).toBeNull()
    expect(screen.queryByLabelText(/^Apps:/)).toBeNull()
    expect(screen.getByText(/hermes hq integrations/)).toBeTruthy()
  })

  it('an older connector without integrations: no card', async () => {
    await open({ hermes: { version: '0.23.2' } })
    expect(await screen.findByLabelText('Gateway contract: Not checked')).toBeTruthy()
    expect(screen.queryByText('Integrations')).toBeNull()
  })
})

describe('backend detail: AC-14 and the contract fact', () => {
  it('out of range: the AC-14 sentence, chat stays off', async () => {
    await open({ ...ON, hermes: { version: '0.23.0' } })
    expect(await screen.findByText('This backend runs Hermes 0.23.0; HQ needs 0.23.2–0.23.x. Chat stays off until the backend is updated.')).toBeTruthy()
  })

  it('drift: the warning and the change count', async () => {
    await open({ ...ON, contract: { pinned_tag: 'v2026.10.22', backend: { available: true, match: false, drift: ['a', 'b'] } } })
    expect(await screen.findByText(/differs from the build HQ was tested against \(2 gateway changes\)/)).toBeTruthy()
    expect(screen.getByLabelText('Gateway contract: 2 changes from the tested build (pinned v2026.10.22)')).toBeTruthy()
  })
})

/**
 * A-V2 C10 / Anton C10 (spec 3.1, AC-90, SR-45): the seat this phone holds on the backend, said in
 * words where the operator looks. Viewer: the read-only bar instead of the full-access sentence.
 * Staff: chats, does not approve. Owner / CLI-QR (no role): unchanged.
 */
describe('backend detail: the Visa seat on this phone', () => {
  async function openAs(over: Partial<BackendRecord>, caps: Record<string, unknown> = ON) {
    const rec = await pairedRecord(over)
    mockParams.id = rec.id
    serve(caps)
    await render(<BackendDetail />)
    return rec
  }

  it('a viewer: the read-only bar, never the full-access sentence, and the role among the facts', async () => {
    await openAs({ role: 'viewer', business: 'Mudiwahood TV' })
    expect(await screen.findByTestId('read-only-bar')).toBeTruthy()
    expect(screen.queryByText(/full operator access/)).toBeNull()
    expect(screen.getByLabelText('Your role: View only in Mudiwahood TV (Muchiround Visa)')).toBeTruthy()
  })

  it('staff: says they can chat but not approve', async () => {
    await openAs({ role: 'staff', business: 'Mudiwahood TV' })
    expect(await screen.findByText('You can chat with the team on Mudiwahood TV, but not approve. Read-only for decisions in the app.')).toBeTruthy()
    expect(screen.queryByTestId('read-only-bar')).toBeNull()
    expect(screen.getByLabelText('Your role: Staff in Mudiwahood TV (Muchiround Visa)')).toBeTruthy()
  })

  it('an owner keeps the full-access sentence and still shows the role', async () => {
    await openAs({ role: 'owner', business: 'Muchiround' })
    expect(await screen.findByText(/full operator access/)).toBeTruthy()
    expect(screen.getByLabelText('Your role: Owner in Muchiround (Muchiround Visa)')).toBeTruthy()
  })

  it('a CLI/QR pair has no Visa role: no role fact, full access', async () => {
    await openAs({})
    expect(await screen.findByText(/full operator access/)).toBeTruthy()
    expect(screen.queryByLabelText(/^Your role:/)).toBeNull()
  })
})
