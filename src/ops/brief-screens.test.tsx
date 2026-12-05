/**
 * Briefs tab and brief reader (slice D5) with the brief book mocked: the list shows author faces
 * and unread dots, the sections stay collapsible one at a time, and the reader shows the byline,
 * the date line with the read time, the decision chips, and "Reply to <author>", which only opens
 * the existing chat route with the author's profile.
 */
import { fireEvent, render, screen } from '@testing-library/react-native'

import OpsTab from '../../app/(tabs)/ops'
import BriefScreen from '../../app/brief/[backend]/[id]'
import type { Brief, BriefFeed, OpenItem } from './briefs'
import { briefDateLine, clockTime, longDate, readMinutes } from './brief-reader'

const mockRouter = { replace: jest.fn(), push: jest.fn(), back: jest.fn() }
const mockParams: Record<string, string> = {}
const REC = {
  id: 'b1',
  origin: 'https://hq.test',
  deviceId: 'd_1',
  label: 'Kuda S26',
  name: 'Kuda S26',
  profile: '',
  status: 'active',
  pairedAt: 1,
  fingerprint: 'x',
  securityLevel: 'tee',
  approvalKey: false
}
const NOW_S = Math.floor(Date.now() / 1000)

const mockState: { feed: BriefFeed; brief: { brief: Brief; stale: boolean } | null; open: OpenItem[] | null; read: string[] } = {
  feed: { briefs: [], count: 0, unread: [], at: null, stale: false },
  brief: null,
  open: null,
  read: []
}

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
    Stack: { Screen: () => null },
    useLocalSearchParams: () => mockParams,
    useFocusEffect: (cb: () => void) => useEffect(cb, [cb])
  }
})
jest.mock('../backends', () => ({
  backendStore: { get: async () => REC },
  clientFor: () => ({}),
  backendName: () => 'hq.test'
}))
jest.mock('../ui/backend-switcher', () => ({
  TabRootHeader: () => null,
  useSelectedBackend: () => ({ all: [REC], usable: [REC], record: REC, reload: () => undefined }),
  useRegistry: () => new Map()
}))
jest.mock('./store', () => ({
  briefBook: {
    cached: async () => mockState.feed,
    refresh: async () => mockState.feed,
    open: async () => mockState.brief,
    markRead: async (_b: string, id: string) => void mockState.read.push(id)
  },
  openItems: async () => mockState.open
}))

const summary = (id: string, profile: string, over: Partial<Brief> = {}): Brief => ({ id, kind: 'daily', title: `Brief ${id}`, profile, createdAt: NOW_S - 600, decisions: 0, body: '', ...over })

beforeEach(() => {
  mockRouter.push.mockClear()
  mockState.read = []
  mockState.open = null
})

describe('Briefs tab (D5)', () => {
  it('lists briefs with the author and an unread dot; sections toggle one at a time', async () => {
    mockState.feed = { briefs: [summary('br_1', 'default', { decisions: 1 }), summary('br_2', 'warren')], count: 2, unread: ['br_1'], at: Date.now(), stale: false }
    await render(<OpsTab />)
    expect(await screen.findByText('Brief br_1')).toBeTruthy()
    expect(screen.getByText('hq.test · 1 unread')).toBeTruthy()
    expect(screen.getByText('Nick · Daily · Today')).toBeTruthy()
    expect(screen.getByText('Warren · Daily · Today')).toBeTruthy()
    expect(screen.getByTestId('brief-unread-br_1')).toBeTruthy()
    expect(screen.queryByTestId('brief-unread-br_2')).toBeNull()
    // a11y labels are the A8 ones.
    expect(screen.getByLabelText('Unread. Daily brief: Brief br_1. Today. 1 decision')).toBeTruthy()
    const section = screen.getByTestId('ops-section-briefs')
    expect(section.props.accessibilityLabel).toBe('Briefs, 1 unread')
    expect(section.props.accessibilityState.expanded).toBe(true)
    await fireEvent.press(section)
    expect(screen.queryByText('Brief br_1')).toBeNull()
    expect(screen.getByTestId('ops-section-briefs').props.accessibilityState.expanded).toBe(false)
    await fireEvent.press(screen.getByTestId('ops-section-briefs'))
    await fireEvent.press(screen.getByTestId('brief-br_1'))
    expect(mockRouter.push).toHaveBeenCalledWith('/brief/b1/br_1')
  })

  it('shows "No briefs yet" before the first brief (AC-53), and the offline notice when stale', async () => {
    mockState.feed = { briefs: [], count: 0, unread: [], at: Date.now() - 3600_000, stale: true }
    await render(<OpsTab />)
    expect(await screen.findByText('No briefs yet')).toBeTruthy()
    expect(screen.getByText(/Offline\. Showing briefs from/)).toBeTruthy()
  })
})

describe('Brief reader (D5)', () => {
  beforeEach(() => {
    mockParams.backend = 'b1'
    mockParams.id = 'br_1'
  })

  it('byline, headline, date line with read time, chips; marks read; Reply opens the author chat', async () => {
    mockState.brief = { brief: summary('br_1', 'default', { title: 'Two blockers on Sales', body: '## Needs you\n\n[Merge PR #412](hq-decision:k_1)\n\nLeila: two leads stalled.' }), stale: false }
    mockState.open = []
    await render(<BriefScreen />)
    expect(await screen.findByRole('header', { name: 'Two blockers on Sales' })).toBeTruthy()
    expect(screen.getByText('Nick')).toBeTruthy()
    expect(screen.getByText(`Chief of staff · ${clockTime(NOW_S - 600)}`)).toBeTruthy()
    expect(screen.getByText(`Daily brief · ${longDate(NOW_S - 600, Date.now())} · 1 min read`)).toBeTruthy()
    expect(await screen.findByTestId('chip-k_1')).toBeTruthy()
    expect(screen.getByLabelText('Decision: Merge PR #412. Already decided')).toBeTruthy()
    expect(mockState.read).toEqual(['br_1'])
    await fireEvent.press(screen.getByRole('button', { name: 'Reply to Nick' }))
    expect(mockRouter.push).toHaveBeenCalledWith({ pathname: '/chat/[backend]/[session]', params: { backend: 'b1', session: 'new', profile: 'default' } })
  })

  it('the offline copy says so; a brief that is neither cached nor reachable is an error', async () => {
    mockState.brief = { brief: summary('br_1', 'warren', { body: 'Close is done.' }), stale: true }
    const first = await render(<BriefScreen />)
    expect(await screen.findByText('Offline. This is the copy saved on this phone.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Reply to Warren' })).toBeTruthy()
    await first.unmount()
    mockState.brief = null
    await render(<BriefScreen />)
    expect(await screen.findByText("This brief isn't cached and the backend can't be reached.")).toBeTruthy()
  })
})

describe('brief reader text', () => {
  it('formats the date, the clock time and the read time', () => {
    const at = new Date(2026, 10, 1, 8, 2).getTime() / 1000
    expect(longDate(at, new Date(2026, 10, 2).getTime())).toBe('Sunday 1 November')
    expect(longDate(at, new Date(2027, 0, 2).getTime())).toBe('Sunday 1 November 2026')
    expect(clockTime(at)).toBe('08:02')
    expect(readMinutes('')).toBe(1)
    expect(readMinutes(Array.from({ length: 401 }, () => 'word').join(' '))).toBe(3)
    expect(readMinutes('[link text](https://example.com/a/very/long/path) ## # - * |')).toBe(1)
    expect(briefDateLine('weekly', at, 'x', new Date(2026, 10, 2).getTime())).toBe('Weekly brief · Sunday 1 November · 1 min read')
  })
})
