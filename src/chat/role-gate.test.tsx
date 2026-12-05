/**
 * A-V2 C10 / Anton C10 (spec 3.1, AC-90, SR-45): the viewer seat is read-only in the chat.
 *
 * The connector refuses a viewer's writes on its own routes; the app must not draw the controls
 * that would fail. A viewer: the read-only bar above the composer, the view-only composer in place
 * of the input, no attach / dictate / send, and a held request card with no buttons, just who
 * decides. A staff seat keeps chat (they answer T0 clarify, never approve).
 */
import { render, screen } from '@testing-library/react-native'

import ChatScreen from '../../app/chat/[backend]/[session]'
import type { BackendRecord } from '../backends/store'

const mockParams: { backend?: string; session?: string; profile?: string } = { backend: 'b1', session: 's1', profile: 'linus' }
const mockRouter = { back: jest.fn(), push: jest.fn(), replace: jest.fn(), setParams: jest.fn() }
const mockState: { record: BackendRecord; held: unknown[] } = {
  record: { id: 'b1', origin: 'https://hq.example', deviceId: 'd1', label: 'Kuda phone', name: 'Kuda phone', profile: '', status: 'active', pairedAt: 1, fingerprint: 'aaaa', securityLevel: 'tee', approvalKey: true },
  held: []
}

const mockView = {
  liveId: 's1',
  storedId: 's1',
  loading: false,
  cachedAt: 0,
  loadError: '',
  folderLabel: null,
  folderNotice: null,
  queue: [],
  transcript: {
    items: [],
    usage: { contextPercent: 20, contextUsed: 2000, contextMax: 100000 },
    autonomy: { yolo: false, approvalMode: '' },
    status: '',
    serverQueued: 0,
    subagents: [],
    todos: []
  }
}

const mockSession = {
  current: mockView,
  subscribe: () => () => undefined,
  clearToast: () => undefined,
  open: async () => undefined,
  close: () => undefined,
  send: async () => undefined,
  queue: async () => undefined,
  stop: async () => undefined,
  branch: async () => 's2',
  setArchived: async () => undefined,
  removeQueued: async () => undefined,
  rename: async () => undefined,
  steer: async () => undefined,
  stopSubagent: () => undefined,
  turnOffAutonomy: async () => undefined,
  setAutonomy: async () => undefined,
  loadModels: async () => [],
  setModel: async () => undefined
}

jest.mock('react-native-safe-area-context', () => {
  const { View } = jest.requireActual('react-native')
  return { SafeAreaView: View, useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }
})
jest.mock('expo-router', () => ({
  get router() {
    return mockRouter
  },
  Stack: { Screen: () => null },
  useLocalSearchParams: () => mockParams,
  useFocusEffect: (cb: () => void) => jest.requireActual('react').useEffect(cb, [cb])
}))
jest.mock('expo-audio', () => ({
  createAudioPlayer: () => ({ play: () => undefined, pause: () => undefined, remove: () => undefined, seekTo: () => undefined, addListener: () => ({ remove: () => undefined }) }),
  setAudioModeAsync: async () => undefined,
  useAudioPlayer: () => ({ play: () => undefined, pause: () => undefined })
}))
jest.mock('expo-secure-store', () => ({ getItemAsync: async () => null, setItemAsync: async () => undefined, deleteItemAsync: async () => undefined }))
jest.mock('../backends', () => ({
  // B1: the composer reads the paired-backend roster for @mentions on mount.
  backendStore: { get: async () => mockState.record, list: async () => [mockState.record] },
  clientFor: () => ({ request: async () => ({}) }),
  confirmWithBiometric: async () => true,
  onBackendWiped: () => () => undefined,
  deviceKeys: { capabilities: () => ({ biometricStrong: 'available' }), signWithBiometric: async () => undefined, randomBytes: () => new Uint8Array(16) },
  hostOf: (o: string) => o.replace(/^https?:\/\//, '')
}))
jest.mock('./runtime', () => ({
  chatFor: () => mockSession,
  drafts: { get: async () => null, set: async () => undefined, move: async () => undefined },
  liveFor: () => ({ backendId: 'b1', requests: new (jest.requireActual('./requests').RequestCenter)({ deliver: async () => 'ok' }), liveSessions: new Map(), conn: { request: async () => ({}), resume: () => undefined, onStatus: () => () => undefined, current: { state: 'open', detail: '', attempt: 0 } }, acked: new Set() }),
  useChatView: () => mockView,
  useHeldRequests: () => mockState.held,
  useLinkStatus: () => ({ state: 'open', detail: '', attempt: 0 })
}))
jest.mock('../ui/compat-gate', () => ({
  CompatGate: ({ children }: { children: React.ReactNode }) => children,
  CompatMessage: () => null,
  rememberCompat: () => undefined,
  clearCompatCache: () => undefined
}))
jest.mock('../voice', () => ({
  speech: { stop: async () => undefined, state: () => 'idle' },
  useDictation: () => ({ state: 'idle', elapsedMs: 0, stop: async () => undefined, cancel: async () => undefined }),
  useSpeechState: () => 'idle'
}))
jest.mock('../settings/read-aloud', () => ({
  useReadAloud: () => undefined,
  createReadAloudSetting: () => ({ get: async () => false, set: async () => undefined, subscribe: () => () => undefined, current: false })
}))
jest.mock('../home/use-kind-chip', () => ({ useKindChip: () => '' }))
jest.mock('../share', () => ({ mergeDraft: (_d: string, t: string) => t, takeHandoff: () => null }))

const ORIGIN = 'https://hq.example'

beforeEach(() => {
  mockState.record = { ...mockState.record, id: 'b1', origin: ORIGIN }
  mockState.held = []
  mockRouter.back.mockReset()
})

describe('chat: viewer seat (A-V2 C10)', () => {
  it('a viewer gets the read-only bar and the view-only composer: no Message field, no send', async () => {
    mockState.record = { ...mockState.record, role: 'viewer', business: 'Mudiwahood TV' }
    await render(<ChatScreen />)
    expect(await screen.findByTestId('read-only-bar')).toBeTruthy()
    expect(screen.getByTestId('view-only-composer')).toBeTruthy()
    // Nothing that would send: no text field, no send circle, no attach, no dictation.
    expect(screen.queryByLabelText('Message')).toBeNull()
    expect(screen.queryByTestId('attach')).toBeNull()
    expect(screen.queryByTestId('dictate')).toBeNull()
  })

  it('staff keeps the composer (they chat, they do not approve)', async () => {
    mockState.record = { ...mockState.record, role: 'staff', business: 'Mudiwahood TV' }
    await render(<ChatScreen />)
    expect(await screen.findByLabelText('Message')).toBeTruthy()
    expect(screen.queryByTestId('view-only-composer')).toBeNull()
    expect(screen.queryByTestId('read-only-bar')).toBeNull()
  })

  it('an operator (CLI/QR paired, no Visa role) keeps the composer', async () => {
    await render(<ChatScreen />)
    expect(await screen.findByLabelText('Message')).toBeTruthy()
    expect(screen.queryByTestId('read-only-bar')).toBeNull()
  })
})
