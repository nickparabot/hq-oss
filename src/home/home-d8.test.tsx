/**
 * D8 (HQ v2 chats spec Part A) on the real Home container: AC-C2, AC-C4, AC-C5, AC-C6, AC-C13,
 * AC-C14, AC-C15, AC-C16, AC-C18, and the D7c visual follow-ups AC-C19 to AC-C21.
 *
 * Home's data hooks and socket are stubbed, as in needs-you-fold.test.tsx: this pins the layout.
 * The chat lists carry real `source` values; pins come from the real phone-local store.
 */
import { act, fireEvent, render, screen, within } from '@testing-library/react-native'
import { StyleSheet } from 'react-native'

import HomeTab from '../../app/(tabs)/home'
import { backendStore, forgetBackend, selection } from '../backends'
import type { BackendRecord } from '../backends/store'
import type { ProfileSummary } from '../chat/api'
import type { InboxEntry, InboxItem } from '../decisions/inbox'
import { aliasFor } from '../pairing/key-api'
import { createSoftDeviceKey, type SoftDeviceKey } from '../testing/soft-device-key'
import { colors, size } from '../ui/theme'
import { chatMarks } from './chat-marks'
import { leftEyeInset } from '../ui/agent-avatar'
import { FOLD_FACE, FOLD_FACE_RING, FOLD_FACE_STEP } from './home-view'
import type { HomeSession } from './model'

const mockKeys: { current: SoftDeviceKey } = { current: createSoftDeviceKey() }
const mockStore = new Map<string, string>()
const mockNeeds: { high: InboxEntry[]; other: InboxEntry[]; count: number } = { high: [], other: [], count: 0 }
const mockPush = jest.fn()
const NOW = Date.now()
const S = (min: number) => (NOW - min * 60_000) / 1000

const profiles: ProfileSummary[] = [
  { name: 'nick', displayName: 'Nick', description: '', isDefault: true, model: '', botChat: { id: 'bot-nick', title: 'Bot Chat' } },
  { name: 'linus', displayName: 'Linus', description: '', isDefault: false, model: '', botChat: null },
  { name: 'meredith', displayName: 'Meredith', description: '', isDefault: false, model: '', botChat: null }
]
const sess = (id: string, profile: string, source: string | undefined, min: number, title = `Title ${id}`): HomeSession => {
  const r: HomeSession = { id, profile, title, preview: `Preview ${id}`, startedAt: S(min), lastActive: S(min), messageCount: 2 }
  if (source !== undefined) r.source = source
  return r
}
const SESSIONS: HomeSession[] = [
  sess('h-1', 'linus', 'hq', 5, 'Deploy finished'),
  sess('w-1', 'nick', 'webhook', 60, 'A6 push notifications progress'),
  sess('cr-1', 'nick', 'cron', 120, 'Muchiround daily brief'),
  sess('t-1', 'meredith', 'telegram', 200, 'Spec v1.0 is up'),
  sess('k-1', 'linus', 'kanban', 300),
  sess('x-1', 'nick', 'something_new', 400)
]
const mockChats = {
  sessions: SESSIONS as HomeSession[] | null,
  status: new Map<string, string>(),
  query: '',
  filter: '',
  setFilter: jest.fn(),
  openAgent: jest.fn(),
  open: jest.fn(),
  togglePin: jest.fn(async () => undefined),
  archive: jest.fn(async () => undefined)
}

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
    router: { replace: jest.fn(), push: (...a: unknown[]) => mockPush(...a), back: jest.fn() },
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
  useHomeChats: () => {
    const all = mockChats.sessions
    const shown = all && mockChats.filter ? all.filter((s) => s.profile === mockChats.filter) : all
    return {
      profiles,
      labelOf: (p: { displayName: string }) => p.displayName,
      activity: new Map(),
      waiting: new Map([['nick', 1]]),
      status: mockChats.status,
      working: 0,
      current: profiles.find((p) => p.name === mockChats.filter) ?? null,
      pinOwner: profiles.find((p) => p.name === mockChats.filter) ?? profiles[0],
      sessions: shown,
      everySession: all,
      shown: shown ?? [],
      error: '',
      query: mockChats.query,
      filter: mockChats.filter,
      newChatDefault: 'nick',
      load: async () => undefined,
      setQuery: () => undefined,
      setFilter: mockChats.setFilter,
      open: mockChats.open,
      openAgent: mockChats.openAgent,
      newChat: () => undefined,
      archive: mockChats.archive,
      togglePin: mockChats.togglePin
    }
  }
}))

function card(n: number, high: boolean, assignee: string): InboxEntry {
  const item: InboxItem = { key: `kanban:default:t_${n}`, source: 'needs_input', tier: high ? 'T1' : 'T0', question: `Card ${n}`, context: '', at: n, version: '1', recommended: null, kanban: { assignee } as InboxItem['kanban'] }
  return { type: 'local', key: item.key, at: n, item }
}

let record: BackendRecord

beforeEach(async () => {
  mockStore.clear()
  mockPush.mockReset()
  Object.assign(mockChats, { sessions: SESSIONS, status: new Map(), query: '', filter: '' })
  mockChats.setFilter.mockReset()
  mockChats.openAgent.mockReset()
  mockChats.togglePin.mockClear()
  mockNeeds.high = []
  mockNeeds.other = []
  mockNeeds.count = 0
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

/** testIDs of Home's chat list, in order. */
const listOrder = () =>
  screen
    .queryAllByTestId(/^chat-/)
    .map((n) => n.props.testID as string)
    .filter((id) => !id.startsWith('chat-automations-') && id !== 'chat-off')

describe('Home: Conversations and one Automations row (AC-C2, AC-C3, AC-C5)', () => {
  it('Bot Chat pin, pinned rows, the Automations row, then Conversations; no Automation among them', async () => {
    await chatMarks.pin(record.id, 'cr-1')
    await renderHome()
    expect(listOrder()).toEqual(['chat-pinned', 'chat-cr-1', 'chat-automations', 'chat-h-1', 'chat-t-1'])
    // A pinned Automation shows its source label in the meta line.
    expect(screen.getByTestId('chat-cr-1').props.accessibilityLabel).toBe('Muchiround daily brief. Preview cr-1. Cron · 2 h ago')
    expect(screen.getByTestId('chat-automations-meta')).toHaveTextContent('4 this week · Webhook: A6 push notifications progress')
  })

  it('hidden when the filter has no Automations; continued by you lists in Conversations', async () => {
    mockChats.sessions = SESSIONS.filter((s) => s.source === 'hq' || s.source === 'telegram')
    await renderHome()
    expect(screen.queryByTestId('chat-automations')).toBeNull()
    expect(listOrder()).toEqual(['chat-pinned', 'chat-h-1', 'chat-t-1'])
  })

  it('a continued Automation moves to Conversations on this phone (AC-C12)', async () => {
    await chatMarks.markContinued(record.id, 'w-1')
    await renderHome()
    expect(listOrder()).toEqual(['chat-pinned', 'chat-automations', 'chat-h-1', 'chat-w-1', 'chat-t-1'])
  })
})

describe('the Automations row (AC-C4, AC-C6, AC-C18)', () => {
  it('reads as one sentence; no badge when nothing waits', async () => {
    await renderHome()
    const row = screen.getByTestId('chat-automations')
    expect(row.props.accessibilityLabel).toBe('Automations, 4 this week, latest Webhook A6 push notifications progress, 1 h ago')
    expect(screen.queryByTestId('chat-automations-badge')).toBeNull()
    expect(row).toBeTruthy()
    expect(within(row).queryAllByTestId('icon-workflow', { includeHiddenElements: true })).toHaveLength(1)
  })

  it('the amber badge counts waiting Automation sessions; the label says so', async () => {
    mockChats.status = new Map([
      ['w-1', 'waiting'],
      ['x-1', 'waiting'],
      ['h-1', 'waiting']
    ])
    await renderHome()
    expect(screen.getByTestId('chat-automations-badge')).toHaveTextContent('2')
    expect(screen.getByTestId('chat-automations').props.accessibilityLabel).toMatch(/, 2 waiting on you$/)
  })

  it('opens the Automations screen with Home\u2019s agent filter', async () => {
    mockChats.filter = 'linus'
    await renderHome()
    await fireEvent.press(screen.getByTestId('chat-automations'))
    expect(mockPush).toHaveBeenCalledWith({ pathname: '/automations/[backend]', params: { backend: record.id, profile: 'linus' } })
  })
})

describe('pin and archive from the row sheet (AC-C13, AC-C14)', () => {
  it('long-press offers Pin (or Unpin) and Archive; the TalkBack action does the same', async () => {
    await chatMarks.pin(record.id, 't-1')
    await renderHome()
    const row = screen.getByTestId('chat-h-1')
    expect(row.props.accessibilityActions).toEqual([{ name: 'longpress', label: 'More actions' }])
    await fireEvent(row, 'accessibilityAction', { nativeEvent: { actionName: 'longpress' } })
    await fireEvent.press(screen.getByLabelText('Pin, Keep it at the top of Chats on this phone.'))
    expect(mockChats.togglePin).toHaveBeenCalledWith(expect.objectContaining({ id: 'h-1', pinned: false }), false)
    await fireEvent(screen.getByTestId('chat-t-1'), 'longPress')
    await fireEvent.press(screen.getByLabelText('Unpin'))
    expect(mockChats.togglePin).toHaveBeenLastCalledWith(expect.objectContaining({ id: 't-1' }), true)
    await fireEvent(screen.getByTestId('chat-t-1'), 'longPress')
    await fireEvent.press(screen.getByLabelText('Archive, Hide from the list. Messages are kept.'))
    expect(mockChats.archive).toHaveBeenCalledWith(expect.objectContaining({ id: 't-1' }))
  })

  it('the Bot Chat pin offers neither', async () => {
    await renderHome()
    expect(screen.getByTestId('chat-pinned').props.accessibilityActions).toBeUndefined()
  })
})

describe('search (AC-C15)', () => {
  it('two labelled groups, Conversations then Automations, with source labels', async () => {
    mockChats.query = 'preview'
    await renderHome()
    await fireEvent.press(screen.getByTestId('home-search'))
    const labels = screen.queryAllByRole('header').map((n) => n.props.accessibilityLabel)
    expect(labels).toEqual(expect.arrayContaining(['Conversations, 2', 'Automations, 4']))
    expect(labels.indexOf('Conversations, 2')).toBeLessThan(labels.indexOf('Automations, 4'))
    expect(screen.queryByTestId('chat-automations')).toBeNull()
    expect(listOrder()).toEqual(['chat-h-1', 'chat-t-1', 'chat-w-1', 'chat-cr-1', 'chat-k-1', 'chat-x-1'])
    expect(screen.getByTestId('chat-k-1').props.accessibilityLabel).toMatch(/Kanban · /)
    expect(screen.getByTestId('chat-x-1').props.accessibilityLabel).toMatch(/Other · something_new · /)
  })
})

describe('the face sheet (AC-C16)', () => {
  it('tap still opens the Bot Chat; long-press or "More for <agent>" opens the sheet', async () => {
    await renderHome()
    const face = screen.getByTestId('agent-nick')
    await fireEvent.press(face)
    expect(mockChats.openAgent).toHaveBeenCalledWith(profiles[0])
    expect(face.props.accessibilityActions).toEqual([{ name: 'longpress', label: 'More for Nick' }])
    await fireEvent(face, 'accessibilityAction', { nativeEvent: { actionName: 'longpress' } })
    expect(screen.getByLabelText('Bot Chat')).toBeTruthy()
    await fireEvent.press(screen.getByLabelText("Nick's automations (3)"))
    expect(mockPush).toHaveBeenCalledWith({ pathname: '/automations/[backend]', params: { backend: record.id, profile: 'nick' } })
  })

  it('"<Agent>\u2019s chats" sets the filter; automations with none is disabled', async () => {
    await renderHome()
    await fireEvent(screen.getByTestId('agent-meredith'), 'longPress')
    const none = screen.getByLabelText("Meredith's automations (none)")
    expect(none.props.accessibilityState).toMatchObject({ disabled: true })
    await fireEvent.press(screen.getByLabelText("Meredith's chats, Shows only this agent's chats here"))
    expect(mockChats.setFilter).toHaveBeenCalledWith('meredith')
  })
})

describe('folded Needs you (AC-C19 to AC-C22)', () => {
  beforeEach(() => {
    mockNeeds.high = [card(1, true, 'linus'), card(2, true, 'nick')]
    mockNeeds.other = [card(3, false, 'meredith'), card(4, false, 'warren'), card(5, false, 'anton')]
    mockNeeds.count = 5
  })

  it('one chevron (the header\u2019s); header and summary share the one expand action and state', async () => {
    await renderHome()
    const block = screen.getByTestId('needs-you')
    expect(block).toBeTruthy()
    const chevron = /^icon-chevron(Down|Up)$/
    expect(within(block).queryAllByTestId(chevron, { includeHiddenElements: true })).toHaveLength(1)
    expect(within(screen.getByTestId('needs-you-summary')).queryAllByTestId(chevron, { includeHiddenElements: true })).toHaveLength(0)
    const header = screen.getByTestId('needs-you-toggle')
    const summary = screen.getByTestId('needs-you-summary')
    expect(header.props.accessibilityActions).toEqual([{ name: 'activate', label: 'Expand Needs you' }])
    expect(summary.props.accessibilityActions).toEqual([{ name: 'activate', label: 'Expand Needs you' }])
    expect(summary.props.accessibilityState).toMatchObject({ expanded: false })
    await fireEvent(summary, 'accessibilityAction', { nativeEvent: { actionName: 'activate' } })
    expect(screen.getByTestId('needs-you-toggle').props.accessibilityActions).toEqual([{ name: 'activate', label: 'Collapse Needs you' }])
  })

  it('stacked faces: at most 3 then "+n", overlap at most 30%, a 2 dp canvas ring', async () => {
    await renderHome()
    const faces = screen.getAllByTestId('needs-you-face')
    expect(faces).toHaveLength(3)
    expect(screen.getByText('+2')).toBeTruthy()
    const lefts = faces.map((f) => StyleSheet.flatten(f.props.style).left as number)
    expect(lefts[1] - lefts[0]).toBe(FOLD_FACE_STEP)
    expect(FOLD_FACE_STEP / FOLD_FACE).toBeGreaterThanOrEqual(0.7)
    const ring = StyleSheet.flatten(faces[0].props.style)
    expect(ring.borderWidth).toBe(2)
    expect(ring.borderColor).toBe(colors.light.canvas)
  })

  it('the summary row is the standard row height, like a ChatRow', async () => {
    await renderHome()
    const summary = StyleSheet.flatten(screen.getByTestId('needs-you-summary').props.style)
    const chatRow = StyleSheet.flatten(screen.getByTestId('chat-h-1').props.style)
    expect(summary.minHeight).toBe(size.row)
    expect(chatRow.minHeight).toBe(size.row)
    expect(screen.getByTestId('needs-you-summary').props.accessibilityLabel).toBe('5 waiting, 2 high risk waiting')
  })
})

describe('D8.1 polish (Nick\u2019s D8 QA)', () => {
  it('the Bot Chat row shows its last message and time, not "Bot Chat" twice', async () => {
    mockChats.sessions = [...SESSIONS, { ...sess('bot-nick', 'nick', 'hq', 30, 'Bot Chat'), preview: 'Brief is up. Two decisions wait.' }]
    await renderHome()
    const row = screen.getByTestId('chat-pinned')
    expect(within(row).getByText('Brief is up. Two decisions wait.')).toBeTruthy()
    expect(within(row).getByText('30 min ago')).toBeTruthy()
    expect(within(row).queryAllByText('Bot Chat')).toHaveLength(1)
  })

  it('an empty Bot Chat says hello instead', async () => {
    await renderHome()
    const row = screen.getByTestId('chat-pinned')
    expect(within(row).getByText('Say hello')).toBeTruthy()
    expect(within(row).queryAllByText('Bot Chat')).toHaveLength(1)
  })

  it('search rows: source chips, "Other" for an unknown source, the raw value for TalkBack only', async () => {
    mockChats.query = 'preview'
    await renderHome()
    await fireEvent.press(screen.getByTestId('home-search'))
    const x = screen.getByTestId('chat-x-1')
    expect(within(x).getByTestId('row-source-chip')).toBeTruthy()
    expect(within(x).getByText('Other')).toBeTruthy()
    expect(within(x).queryByText(/something_new/)).toBeNull()
    expect(x.props.accessibilityLabel).toMatch(/Other · something_new · /)
    expect(within(screen.getByTestId('chat-cr-1')).getByText('Cron')).toBeTruthy()
    // Conversations carry no chip.
    expect(within(screen.getByTestId('chat-h-1')).queryByTestId('row-source-chip')).toBeNull()
  })

  it('a pinned Automation on Home carries its source chip', async () => {
    await chatMarks.pin(record.id, 'cr-1')
    await renderHome()
    const row = screen.getByTestId('chat-cr-1')
    expect(within(row).getByText('Cron')).toBeTruthy()
    expect(within(row).getByTestId('row-source-chip')).toBeTruthy()
  })

  it('folded faces: the previous face and its ring stop short of the next face\u2019s left eye', () => {
    // Covered width of the next face's disc = previous ringed right edge - next disc's left edge.
    const covered = (FOLD_FACE + 2 * FOLD_FACE_RING) - (FOLD_FACE_STEP + FOLD_FACE_RING)
    expect(covered).toBeLessThan(leftEyeInset(FOLD_FACE) - 1)
    expect((FOLD_FACE - FOLD_FACE_STEP) / FOLD_FACE).toBeLessThanOrEqual(0.3)
  })
})
