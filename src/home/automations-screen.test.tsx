/**
 * D8 Automations screen (HQ v2 chats spec A.5): AC-C7, AC-C8, AC-C9, AC-C13, AC-C14.
 *
 * The chat data hook is stubbed so each state (skeleton, empty, error, offline-stale, list) is set
 * directly; the screen's own window, segments and "Show older" run for real.
 */
import { act, fireEvent, render, screen, within } from '@testing-library/react-native'
import { Dimensions, StyleSheet } from 'react-native'

import { Automations } from '../../app/automations/[backend]'
import type { BackendRecord } from '../backends/store'
import type { ProfileSummary } from '../chat/api'
import type { Live } from '../chat/runtime'
import type { HomeSession } from './model'

const NOW = Date.now()
const S = (min: number) => (NOW - min * 60_000) / 1000
const DAY = 24 * 60
const mockPush = jest.fn()
const mockLink = { state: 'open' }

const profiles: ProfileSummary[] = [
  { name: 'nick', displayName: 'Nick', description: '', isDefault: true, model: '', botChat: { id: 'bot-nick', title: 'Bot Chat' } },
  { name: 'linus', displayName: 'Linus', description: '', isDefault: false, model: '', botChat: null }
]
const sess = (id: string, profile: string, source: string | undefined, min: number, title = `Title ${id}`): HomeSession => {
  const r: HomeSession = { id, profile, title, preview: '', startedAt: S(min), lastActive: S(min), messageCount: 2 }
  if (source !== undefined) r.source = source
  return r
}
const SESSIONS: HomeSession[] = [
  sess('h-1', 'linus', 'hq', 5, 'A human chat'),
  sess('w-1', 'nick', 'webhook', 60, 'A6 push notifications progress'),
  sess('cr-1', 'nick', 'cron', 120, 'Muchiround daily brief'),
  sess('k-1', 'linus', 'kanban', 300, ''),
  sess('e-1', 'nick', '', 400, 'Empty source run'),
  sess('w-old', 'nick', 'webhook', 8 * DAY, 'Last week'),
  sess('cr-old', 'nick', 'cron', 9 * DAY, 'Older brief')
]

const mockChats = {
  sessions: SESSIONS as HomeSession[] | null,
  error: '',
  cachedAt: null as number | null,
  status: new Map<string, string>(),
  load: jest.fn(async () => undefined),
  togglePin: jest.fn(async () => undefined),
  archive: jest.fn(async () => undefined)
}

jest.mock('react-native-safe-area-context', () => {
  const { View } = jest.requireActual('react-native')
  return { SafeAreaView: View, useSafeAreaInsets: () => ({ top: 0, bottom: 24, left: 0, right: 0 }) }
})
jest.mock('expo-router', () => ({
  router: { push: (...a: unknown[]) => mockPush(...a), back: jest.fn(), replace: jest.fn() },
  Stack: { Screen: () => null },
  useLocalSearchParams: () => ({})
}))
jest.mock('expo-secure-store', () => {
  const m = new Map<string, string>()
  return {
    getItemAsync: async (k: string) => m.get(k) ?? null,
    setItemAsync: async (k: string, v: string) => void m.set(k, v),
    deleteItemAsync: async (k: string) => void m.delete(k)
  }
})
jest.mock('../chat/runtime', () => ({ useLinkStatus: () => mockLink }))
jest.mock('./use-home-chats', () => ({
  useHomeChats: () => ({
    profiles,
    labelOf: (p: { displayName: string }) => p.displayName,
    current: null,
    sessions: mockChats.sessions,
    error: mockChats.error,
    cachedAt: mockChats.cachedAt,
    status: mockChats.status,
    load: mockChats.load,
    togglePin: mockChats.togglePin,
    archive: mockChats.archive,
    setFilter: jest.fn()
  })
}))

const record = { id: 'b1', origin: 'https://hq.test', label: 'agentbox', name: 'agentbox' } as unknown as BackendRecord
const live = { conn: {} } as unknown as Live

beforeEach(() => {
  Object.assign(mockChats, { sessions: SESSIONS, error: '', cachedAt: null, status: new Map() })
  mockLink.state = 'open'
  mockPush.mockReset()
  mockChats.load.mockClear()
  mockChats.togglePin.mockClear()
  mockChats.archive.mockClear()
})

async function renderScreen() {
  await render(<Automations record={record} live={live} initialFilter="" />)
  await act(async () => undefined)
}
const rowIds = () => screen.queryAllByTestId(/^automation-/).map((n) => n.props.testID as string)

describe('the list (AC-C7)', () => {
  it('Automation rows from the last 7 days only, newest first; no Conversations', async () => {
    await renderScreen()
    expect(rowIds()).toEqual(['automation-w-1', 'automation-cr-1', 'automation-k-1', 'automation-e-1'])
  })

  it('each row: title (or "Untitled <label> run"), "<Label> · <agent> · <age>"', async () => {
    await renderScreen()
    const w = screen.getByTestId('automation-w-1')
    expect(w.props.accessibilityLabel).toMatch(/^A6 push notifications progress\. Webhook · Nick · 1 h/)
    expect(screen.getByTestId('automation-k-1').props.accessibilityLabel).toMatch(/^Untitled kanban run\. Kanban · Linus · /)
    expect(screen.getByTestId('automation-e-1').props.accessibilityLabel).toMatch(/Other · Nick · /)
  })

  it('a waiting session shows the waiting state', async () => {
    mockChats.status = new Map([['cr-1', 'waiting']])
    await renderScreen()
    expect(screen.getByTestId('automation-cr-1').props.accessibilityLabel).toContain('Waiting on you')
    expect(screen.getByTestId('automation-w-1').props.accessibilityLabel).not.toContain('Waiting on you')
  })

  it('"Show older (<n>)" adds the older loaded rows in place', async () => {
    await renderScreen()
    const more = screen.getByTestId('automations-show-older')
    expect(within(more).getByText('Show older (2)')).toBeTruthy()
    await fireEvent.press(more)
    expect(rowIds()).toEqual(['automation-w-1', 'automation-cr-1', 'automation-k-1', 'automation-e-1', 'automation-w-old', 'automation-cr-old'])
    expect(screen.queryByTestId('automations-show-older')).toBeNull()
  })

  it('tap opens the normal chat screen', async () => {
    await renderScreen()
    await fireEvent.press(screen.getByTestId('automation-w-1'))
    expect(mockPush).toHaveBeenCalledWith({ pathname: '/chat/[backend]/[session]', params: { backend: 'b1', session: 'w-1', profile: 'nick' } })
  })
})

describe('kind filter (AC-C8)', () => {
  it('All · Webhook · Cron · Kanban · Other with counts; 0 segments hidden', async () => {
    mockChats.sessions = SESSIONS.filter((s) => s.id !== 'k-1')
    await renderScreen()
    const tabs = within(screen.getByTestId('automations-kind'))
    expect(tabs.getByLabelText('All, 3')).toBeTruthy()
    expect(tabs.getByLabelText('Webhook, 1')).toBeTruthy()
    expect(tabs.getByLabelText('Cron, 1')).toBeTruthy()
    expect(tabs.getByLabelText('Other, 1')).toBeTruthy()
    expect(tabs.queryByLabelText(/^Kanban/)).toBeNull()
    await fireEvent.press(tabs.getByLabelText('Other, 1'))
    expect(rowIds()).toEqual(['automation-e-1'])
  })
})

describe('states (AC-C9): skeleton, empty, error with Retry, offline-stale are distinct', () => {
  const states = () => ({
    skeleton: !!screen.queryByLabelText('Loading chats'),
    empty: !!screen.queryByTestId('automations-empty'),
    error: !!screen.queryByTestId('automations-error'),
    stale: !!screen.queryByTestId('automations-stale')
  })

  it('first load: the skeleton only', async () => {
    mockChats.sessions = null
    await renderScreen()
    expect(states()).toEqual({ skeleton: true, empty: false, error: false, stale: false })
  })

  it('nothing in the window: the empty sentence, with Show older when older ones exist', async () => {
    mockChats.sessions = SESSIONS.filter((s) => s.id.endsWith('-old') || s.source === 'hq')
    await renderScreen()
    expect(states()).toEqual({ skeleton: false, empty: true, error: false, stale: false })
    expect(screen.getByText('No automations in the last 7 days.')).toBeTruthy()
    expect(screen.getByTestId('automations-show-older')).toBeTruthy()
  })

  it('a load error is never shown as empty; Retry reloads', async () => {
    mockChats.sessions = null
    mockChats.error = 'timed out'
    await renderScreen()
    expect(states()).toEqual({ skeleton: false, empty: false, error: true, stale: false })
    await fireEvent.press(screen.getByText('Retry'))
    expect(mockChats.load).toHaveBeenCalled()
  })

  it('offline with a cache: the cached list, marked stale', async () => {
    mockLink.state = 'closed'
    mockChats.cachedAt = NOW - 10 * 60_000
    await renderScreen()
    expect(states()).toEqual({ skeleton: false, empty: false, error: false, stale: true })
    expect(rowIds()).toHaveLength(4)
  })
})

describe('pin and archive (AC-C13, AC-C14)', () => {
  it('long-press offers Pin and Archive; both go through the shared model', async () => {
    await renderScreen()
    await fireEvent(screen.getByTestId('automation-w-1'), 'longPress')
    await fireEvent.press(screen.getByText('Pin'))
    expect(mockChats.togglePin).toHaveBeenCalledWith(expect.objectContaining({ id: 'w-1' }), false)
    await fireEvent(screen.getByTestId('automation-cr-1'), 'longPress')
    await fireEvent.press(screen.getByText('Archive'))
    expect(mockChats.archive).toHaveBeenCalledWith(expect.objectContaining({ id: 'cr-1' }))
  })
})

describe('D8.1 polish (Nick\u2019s D8 QA)', () => {
  const textOf = (n: { props: { children?: unknown } }): string => {
    const c = n.props.children
    const flat = (x: unknown): string => (Array.isArray(x) ? x.map(flat).join('') : typeof x === 'string' || typeof x === 'number' ? String(x) : x && typeof x === 'object' && 'props' in x ? flat((x as { props: { children?: unknown } }).props.children) : '')
    return flat(c)
  }

  it('the kind filter is a scrolling chip row: at 360 dp no label or count is cut', async () => {
    const dims = jest.spyOn(Dimensions, 'get').mockReturnValue({ width: 360, height: 800, scale: 2, fontScale: 1 })
    mockChats.sessions = [...SESSIONS, sess('x-1', 'nick', 'something_new', 450, 'Partner sync run')]
    await renderScreen()
    const row = screen.getByTestId('automations-kind')
    expect(row.props.horizontal).toBe(true)
    expect(row.props.accessibilityRole).toBe('tablist')
    const keys = ['all', 'webhook', 'cron', 'kanban', 'other']
    const labels = keys.map((k) => screen.getByTestId(`automations-kind-${k}-label`))
    expect(labels.map(textOf)).toEqual(['All 5', 'Webhook 1', 'Cron 1', 'Kanban 1', 'Other 2'])
    for (const l of labels) {
      // Never truncatable: no line cap, no ellipsis mode, and the chip is not squeezed to a share.
      expect(l.props.numberOfLines).toBeUndefined()
      expect(l.props.ellipsizeMode).toBeUndefined()
    }
    for (const k of keys) {
      const tab = screen.getByTestId(`automations-kind-${k}`)
      const st = StyleSheet.flatten(typeof tab.props.style === 'function' ? tab.props.style({ pressed: false }) : tab.props.style)
      expect(st.flex).toBeUndefined()
      expect(st.minHeight).toBeGreaterThanOrEqual(48)
    }
    dims.mockRestore()
  })

  it('an unknown source shows only "Other"; the raw value stays in the TalkBack label', async () => {
    mockChats.sessions = [...SESSIONS, sess('x-1', 'nick', 'something_new', 450, 'Partner sync run')]
    await renderScreen()
    const row = screen.getByTestId('automation-x-1')
    expect(within(row).queryByText(/something_new/)).toBeNull()
    expect(within(row).getByText('Other')).toBeTruthy()
    expect(row.props.accessibilityLabel).toMatch(/^Partner sync run\. Other · something_new · Nick · /)
  })

  it('each row carries its source as a chip, the agent as the preview and the age on the right', async () => {
    await renderScreen()
    const w = screen.getByTestId('automation-w-1')
    expect(within(within(w).getByTestId('row-source-chip')).getByText('Webhook')).toBeTruthy()
    expect(within(w).getByText('Nick')).toBeTruthy()
    expect(within(w).getByText('1 h ago')).toBeTruthy()
    expect(within(screen.getByTestId('automation-e-1')).getByText('Other')).toBeTruthy()
  })

  it('waiting is a compact amber pill, not text beside the title; TalkBack still says "Waiting on you"', async () => {
    mockChats.status = new Map([['cr-1', 'waiting']])
    await renderScreen()
    const row = screen.getByTestId('automation-cr-1')
    expect(row.props.accessibilityLabel).toMatch(/\. Waiting on you$/)
    expect(within(row).queryByText('Waiting on you')).toBeNull()
    expect(within(row).getByTestId('row-waiting-pill')).toBeTruthy()
    expect(within(row).getByText('Waiting')).toBeTruthy()
    expect(within(screen.getByTestId('automation-w-1')).queryByTestId('row-waiting-pill')).toBeNull()
  })
})
