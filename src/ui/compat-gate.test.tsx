/**
 * AC-14 gate on chat surfaces: blocked (no chat, why, a way out), drift warning (chat + notice),
 * unknown (network failure is not a verdict: the chat renders). One /capabilities per backend.
 */
import { fireEvent, render, screen } from '@testing-library/react-native'
import { Text } from 'react-native'

import type { Capabilities } from '../backends/client'
import type { BackendRecord } from '../backends/store'
import { CompatGate, CompatNotice, clearCompatCache } from './compat-gate'

const mockCaps = jest.fn<Promise<Capabilities>, []>()
const mockRouter = { push: jest.fn(), replace: jest.fn() }

jest.mock('../backends', () => ({
  clientFor: () => ({ capabilities: () => mockCaps() }),
  hostOf: (origin: string) => origin.replace(/^https?:\/\//, '')
}))
jest.mock('expo-router', () => ({
  get router() {
    return mockRouter
  }
}))
jest.mock('react-native-safe-area-context', () => {
  const { View } = jest.requireActual('react-native')
  return { SafeAreaView: View }
})

function rec(id: string, origin = `https://${id}.example.com`): BackendRecord {
  return {
    id,
    origin,
    deviceId: 'd_self',
    label: 'Phone',
    name: 'Phone',
    profile: '',
    status: 'active',
    pairedAt: 1,
    fingerprint: 'aa',
    securityLevel: 'tee',
    approvalKey: true
  }
}

const CHAT = <Text>chat surface</Text>

beforeEach(() => {
  clearCompatCache()
  mockCaps.mockReset()
  mockRouter.push.mockReset()
})

describe('CompatGate', () => {
  it('blocked: out of range shows the AC-14 sentence and no chat', async () => {
    mockCaps.mockResolvedValue({ hermes: { version: '0.23.0' } })
    const onSwitch = jest.fn()
    const a = rec('a')
    await render(
      <CompatGate record={a} others={[a, rec('b')]} onSwitch={onSwitch}>
        {CHAT}
      </CompatGate>
    )
    expect(await screen.findByText('This backend runs Hermes 0.23.0; HQ needs 0.23.4–0.23.x.')).toBeTruthy()
    expect(screen.queryByText('chat surface')).toBeNull()
    expect(screen.getByText(/Chat with a\.example\.com is off until it is updated/)).toBeTruthy()
    // The way out: switch to another paired backend (not itself), or open this backend's detail.
    expect(screen.queryByText('Switch to a.example.com')).toBeNull()
    await fireEvent.press(screen.getByText('Switch to b.example.com'))
    expect(onSwitch).toHaveBeenCalledWith('b')
    await fireEvent.press(screen.getByText('About a.example.com'))
    expect(mockRouter.push).toHaveBeenCalledWith({ pathname: '/backend/[id]', params: { id: 'a' } })
  })

  it('warning: drift inside the range renders the chat under a notice', async () => {
    mockCaps.mockResolvedValue({ hermes: { version: '0.23.4' }, contract: { backend: { match: false, drift: ['x', 'y'] } } })
    await render(<CompatGate record={rec('a')}>{CHAT}</CompatGate>)
    expect(await screen.findByText(/differs from the build HQ was tested against \(2 gateway changes\)/)).toBeTruthy()
    expect(screen.getByText('chat surface')).toBeTruthy()
  })

  it('in range and matching: just the chat', async () => {
    mockCaps.mockResolvedValue({ hermes: { version: '0.23.4' }, contract: { backend: { match: true, drift: [] } } })
    await render(<CompatGate record={rec('a')}>{CHAT}</CompatGate>)
    expect(await screen.findByText('chat surface')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('unknown: an unreachable backend is not a verdict, the chat renders', async () => {
    mockCaps.mockRejectedValue(new Error('offline'))
    await render(<CompatGate record={rec('a')}>{CHAT}</CompatGate>)
    expect(await screen.findByText('chat surface')).toBeTruthy()
    expect(screen.queryByText(/HQ needs/)).toBeNull()
  })

  it('checking: a spinner, not the chat, until the backend answers', async () => {
    mockCaps.mockReturnValue(new Promise(() => {}))
    await render(<CompatGate record={rec('a')}>{CHAT}</CompatGate>)
    expect(screen.getByLabelText('Checking the backend version')).toBeTruthy()
    expect(screen.queryByText('chat surface')).toBeNull()
  })

  it('asks /capabilities once per backend (cached across mounts)', async () => {
    mockCaps.mockResolvedValue({ hermes: { version: '0.23.4' } })
    const first = await render(<CompatGate record={rec('a')}>{CHAT}</CompatGate>)
    await screen.findByText('chat surface')
    await first.unmount()
    await render(<CompatGate record={rec('a')}>{CHAT}</CompatGate>)
    expect(screen.getByText('chat surface')).toBeTruthy()
    expect(mockCaps).toHaveBeenCalledTimes(1)
  })
})

describe('CompatNotice', () => {
  it('says chat stays off when out of range', async () => {
    mockCaps.mockResolvedValue({ hermes: { version: '0.21.0' } })
    await render(<CompatNotice record={rec('a')} />)
    expect(await screen.findByText(/runs Hermes 0\.21\.0; HQ needs 0\.23\.4–0\.23\.x\. Chat stays off until the backend is updated\./)).toBeTruthy()
  })

  it('renders nothing when in range or unknown', async () => {
    mockCaps.mockRejectedValue(new Error('offline'))
    const view = await render(<CompatNotice record={rec('a')} />)
    await Promise.resolve()
    expect(view.toJSON()).toBeNull()
  })
})
