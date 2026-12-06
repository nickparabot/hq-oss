/**
 * D7c item 3 (Kuda 2026-11-02: "We need a way to collapse the needs you cards on the home page"):
 * Needs you folds, per backend on this phone. Folding never snoozes or hides anything on a backend,
 * the count stays exact, and a NEW high-risk item re-opens a folded section once (the rule chosen
 * in src/home/needs-you-fold.ts).
 *
 * Home's data hooks and socket are stubbed, as in tab-insets.test.tsx: this pins the container.
 */
import { act, fireEvent, render, screen } from '@testing-library/react-native'

import HomeTab from '../../app/(tabs)/home'
import { backendStore, forgetBackend, selection } from '../backends'
import type { BackendRecord } from '../backends/store'
import type { InboxEntry, InboxItem } from '../decisions/inbox'
import { aliasFor } from '../pairing/key-api'
import { createSoftDeviceKey, type SoftDeviceKey } from '../testing/soft-device-key'
import { createFoldStore, defaultFolded, foldKey, unseenHigh } from './needs-you-fold'

const mockKeys: { current: SoftDeviceKey } = { current: createSoftDeviceKey() }
const mockStore = new Map<string, string>()
const mockNeeds: { high: InboxEntry[]; other: InboxEntry[]; count: number } = { high: [], other: [], count: 0 }
const mockSnooze = jest.fn()

jest.mock('../platform/device-key', () => {
  const actual = jest.requireActual('../pairing/key-api')
  const proxy = new Proxy({}, { get: (_t, prop: string) => (mockKeys.current as unknown as Record<string, unknown>)[prop] })
  return { ...actual, hardwareDeviceKey: proxy }
})
jest.mock('react-native-safe-area-context', () => {
  const { View } = jest.requireActual('react-native')
  return { SafeAreaView: View, useSafeAreaInsets: () => ({ top: 0, bottom: 24, left: 0, right: 0 }) }
})
jest.mock('expo-router', () => {
  const { useEffect } = jest.requireActual('react')
  return {
    router: { replace: jest.fn(), push: jest.fn(), back: jest.fn() },
    Stack: { Screen: () => null },
    useLocalSearchParams: () => ({}),
    useFocusEffect: (cb: () => void) => useEffect(cb, [cb])
  }
})
jest.mock('expo-secure-store', () => ({
  getItemAsync: async (k: string) => mockStore.get(k) ?? null,
  setItemAsync: async (k: string, v: string) => void mockStore.set(k, v),
  deleteItemAsync: async (k: string) => void mockStore.delete(k)
}))
jest.mock('../decisions/store', () => {
  const actual = jest.requireActual('../decisions/store')
  return { ...actual, snooze: (...a: unknown[]) => mockSnooze(...a) }
})
jest.mock('../chat/runtime', () => {
  const conn = { current: { state: 'open', detail: '', attempt: 0 }, onStatus: () => () => undefined, start: () => undefined }
  return { liveFor: () => ({ conn }), useLinkStatus: () => conn.current }
})
jest.mock('../ui/compat-gate', () => ({ useBackendCompat: () => ({ state: 'checking' }), CompatMessage: () => null }))
jest.mock('./use-needs-you', () => ({
  useNeedsYou: () => ({
    now: Date.now(),
    count: mockNeeds.count,
    today: 0,
    refresh: async () => undefined,
    combined: { high: mockNeeds.high, other: mockNeeds.other, offers: [] },
    notice: '',
    dismissNotice: () => undefined,
    card: null,
    elsewhere: [],
    d: { kanbanFailed: {}, kanbanStaleAt: null, backendId: '', kanbanError: '' },
    unreachable: [],
    remotes: {},
    view: { snoozed: 0 },
    activeCount: 1,
    byId: new Map(),
    reg: new Map(),
    open: () => undefined
  })
}))
jest.mock('./use-home-chats', () => ({
  useHomeChats: () => ({
    profiles: [],
    labelOf: (p: { name: string }) => p.name,
    activity: new Map(),
    waiting: new Map(),
    status: new Map(),
    working: 0,
    current: null,
    pinOwner: null,
    sessions: [],
    shown: [],
    error: '',
    query: '',
    filter: '',
    newChatDefault: '',
    load: async () => undefined,
    setQuery: () => undefined,
    setFilter: () => undefined,
    open: () => undefined,
    openAgent: () => undefined,
    newChat: () => undefined,
    archive: async () => undefined
  })
}))

function card(n: number, high: boolean, assignee = `agent${n % 3}`): InboxEntry {
  const item: InboxItem = {
    key: `kanban:default:t_${n}`,
    source: 'needs_input',
    tier: high ? 'T1' : 'T0',
    question: `Card ${n}`,
    context: '',
    at: n,
    version: '1',
    recommended: null,
    kanban: { assignee } as InboxItem['kanban']
  }
  return { type: 'local', key: item.key, at: n, item }
}

function setCards(high: number, other: number, extraHigh: number[] = []) {
  mockNeeds.high = [...Array.from({ length: high }, (_, i) => card(i + 1, true)), ...extraHigh.map((n) => card(n, true))]
  mockNeeds.other = Array.from({ length: other }, (_, i) => card(100 + i, false))
  mockNeeds.count = mockNeeds.high.length + mockNeeds.other.length
}

const shownCards = () => screen.queryAllByText(/^Card \d+$/).map((n) => n.props.children as string)
let record: BackendRecord

beforeEach(async () => {
  mockStore.clear()
  mockSnooze.mockReset()
  mockKeys.current = createSoftDeviceKey()
  for (const r of await backendStore.list()) await forgetBackend(r)
  const id = mockKeys.current.randomBytes(12)
  await mockKeys.current.generateKey(aliasFor('transport', id), 'transport')
  record = { id, origin: 'https://hq.test', deviceId: 'd_1', label: 'Kuda S26', name: 'Kuda S26', profile: '', status: 'active', pairedAt: 1, fingerprint: 'x', securityLevel: 'tee', approvalKey: false }
  await backendStore.put(record)
  selection.set(id)
  globalThis.fetch = jest.fn(async () => ({ ok: false, status: 404, headers: { get: () => null }, text: async () => '{}' })) as unknown as typeof fetch
})

async function renderHome() {
  const view = await render(<HomeTab />)
  await screen.findByTestId('needs-you')
  await act(async () => undefined)
  return view
}

describe('Needs you fold (D7c)', () => {
  it('3 or fewer: open by default, every card, no Show all; the header is a disclosure', async () => {
    setCards(1, 2)
    await renderHome()
    const toggle = screen.getByTestId('needs-you-toggle')
    expect(toggle.props.accessibilityState).toMatchObject({ expanded: true })
    expect(toggle.props.accessibilityLabel).toBe('Needs you, 3 open')
    expect(shownCards()).toHaveLength(3)
    expect(screen.queryByTestId('needs-you-show-all')).toBeNull()
  })

  it('more than 3: folded by default to one summary row; the count stays exact; nothing is snoozed', async () => {
    setCards(3, 9)
    await renderHome()
    expect(screen.getByTestId('needs-you-toggle').props.accessibilityState).toMatchObject({ expanded: false })
    expect(shownCards()).toHaveLength(0)
    const summary = screen.getByTestId('needs-you-summary')
    expect(summary.props.accessibilityLabel).toBe('12 waiting, 3 high risk waiting') // D8 AC-C22: "high risk waiting"
    expect(screen.getByText('3 high risk waiting')).toBeTruthy()
    expect(screen.getByTestId('needs-you-header')).toHaveTextContent('Needs you · 12')
    expect(screen.getByTestId('home-summary')).toHaveTextContent('12 things need you')
    expect(mockSnooze).not.toHaveBeenCalled()
  })

  it('opens to the first 3 cards (high risk first) and "Show all 12"; Show all shows every card', async () => {
    setCards(2, 10)
    await renderHome()
    await fireEvent.press(screen.getByTestId('needs-you-summary'))
    expect(shownCards()).toEqual(['Card 1', 'Card 2', 'Card 100'])
    expect(screen.getByText('High risk · 2')).toBeTruthy()
    expect(screen.getByText('Questions and requests · 10')).toBeTruthy()
    const all = screen.getByTestId('needs-you-show-all')
    expect(all.props.accessibilityLabel).toBe('Show all 12')
    await fireEvent.press(all)
    expect(shownCards()).toHaveLength(12)
    expect(screen.getByTestId('needs-you-show-all').props.accessibilityLabel).toBe('Show fewer')
  })

  it('collapse and expand from the header, with the a11y expanded state', async () => {
    setCards(1, 1)
    await renderHome()
    const toggle = () => screen.getByTestId('needs-you-toggle')
    await fireEvent.press(toggle())
    expect(toggle().props.accessibilityState).toMatchObject({ expanded: false })
    expect(shownCards()).toHaveLength(0)
    expect(screen.getByTestId('needs-you-summary').props.accessibilityLabel).toBe('2 waiting, 1 high risk waiting')
    await fireEvent.press(toggle())
    expect(toggle().props.accessibilityState).toMatchObject({ expanded: true })
    expect(shownCards()).toHaveLength(2)
  })

  it('the choice is remembered per backend on this phone', async () => {
    setCards(1, 1)
    const view = await renderHome()
    await fireEvent.press(screen.getByTestId('needs-you-toggle'))
    expect(JSON.parse(mockStore.get(foldKey(record.id)) ?? '{}')).toEqual({ folded: true, seenHigh: ['kanban:default:t_1'] })
    await view.unmount()
    await renderHome()
    expect(screen.getByTestId('needs-you-toggle').props.accessibilityState).toMatchObject({ expanded: false })
    // Another backend has its own (default) state.
    expect(mockStore.has(foldKey('other-backend'))).toBe(false)
  })

  it('a NEW high-risk item while folded re-opens the section, once', async () => {
    setCards(1, 5)
    const view = await renderHome()
    await fireEvent.press(screen.getByTestId('needs-you-summary'))
    await fireEvent.press(screen.getByTestId('needs-you-toggle'))
    expect(shownCards()).toHaveLength(0)
    // A low-risk arrival keeps it folded.
    setCards(1, 6)
    await view.rerender(<HomeTab />)
    await act(async () => undefined)
    expect(shownCards()).toHaveLength(0)
    // A new high-risk one opens it, with that item in the first three.
    setCards(1, 6, [50])
    await view.rerender(<HomeTab />)
    await act(async () => undefined)
    expect(screen.getByTestId('needs-you-toggle').props.accessibilityState).toMatchObject({ expanded: true })
    expect(shownCards()).toContain('Card 50')
    // Folding again records it as seen: it doesn't re-open for the same item.
    await fireEvent.press(screen.getByTestId('needs-you-toggle'))
    await view.rerender(<HomeTab />)
    await act(async () => undefined)
    expect(screen.getByTestId('needs-you-toggle').props.accessibilityState).toMatchObject({ expanded: false })
  })

  it('the default fold (no choice stored) re-opens for a new high-risk item too', async () => {
    setCards(1, 5)
    const view = await renderHome()
    expect(shownCards()).toHaveLength(0)
    setCards(1, 5, [60])
    await view.rerender(<HomeTab />)
    await act(async () => undefined)
    expect(shownCards()).toContain('Card 60')
  })

  it('nothing waiting: no disclosure, the empty state as before', async () => {
    setCards(0, 0)
    await renderHome()
    expect(screen.queryByTestId('needs-you-toggle')).toBeNull()
    expect(screen.getByRole('header', { name: 'Needs you' })).toBeTruthy()
    expect(screen.getByTestId('needs-you-empty')).toBeTruthy()
  })
})

describe('fold rules (pure)', () => {
  it('defaults by count when nothing is stored', () => {
    expect(defaultFolded(null, 3)).toBe(false)
    expect(defaultFolded(null, 4)).toBe(true)
    expect(defaultFolded({ folded: false, seenHigh: [] }, 40)).toBe(false)
    expect(defaultFolded({ folded: true, seenHigh: [] }, 1)).toBe(true)
  })

  it('unseen high-risk keys', () => {
    expect(unseenHigh(undefined, ['a'])).toEqual([])
    expect(unseenHigh(['a'], ['a', 'b'])).toEqual(['b'])
  })

  it('the store survives a corrupt value and keeps keys SecureStore-safe', async () => {
    const mem = new Map<string, string>([[foldKey('x'), '{nope']])
    const store = createFoldStore({ getItemAsync: async (k) => mem.get(k) ?? null, setItemAsync: async (k, v) => void mem.set(k, v), deleteItemAsync: async (k) => void mem.delete(k) })
    expect(await store.load('x')).toBeNull()
    expect(foldKey('a/b+c=')).toMatch(/^[A-Za-z0-9._-]+$/)
  })
})
