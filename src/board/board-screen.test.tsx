/**
 * Board screens against a mocked backend (AC-46 to AC-49): the three views, Done hidden, the
 * board selector, stale-on-error, and the card detail's Details, Comment and Unblock with comment
 * (the HTTP each sends). The worker log is fetched only when Details is opened.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native'

import BoardTab from '../../app/(tabs)/board'
import CardScreen from '../../app/card/[backend]/[board]/[task]'
import { backendStore, forgetBackend, selection } from '../backends'
import type { BackendRecord } from '../backends/store'
import { aliasFor } from '../pairing/key-api'
import { createSoftDeviceKey, type SoftDeviceKey } from '../testing/soft-device-key'
import { boardCache } from './store'

const mockKeys: { current: SoftDeviceKey } = { current: createSoftDeviceKey() }
const mockRouter = { replace: jest.fn(), push: jest.fn(), back: jest.fn() }
const mockParams: Record<string, string> = {}

jest.mock('../platform/device-key', () => {
  const actual = jest.requireActual('../pairing/key-api')
  const proxy = new Proxy({}, { get: (_t, prop: string) => (mockKeys.current as unknown as Record<string, unknown>)[prop] })
  return { ...actual, hardwareDeviceKey: proxy }
})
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
jest.mock('expo-secure-store', () => {
  const mem = new Map<string, string>()
  return {
    getItemAsync: async (k: string) => mem.get(k) ?? null,
    setItemAsync: async (k: string, v: string) => void mem.set(k, v),
    deleteItemAsync: async (k: string) => void mem.delete(k)
  }
})

const ORIGIN = 'https://hq.test'
const NOW = Math.floor(Date.now() / 1000)
const t = (id: string, status: string, over: Record<string, unknown> = {}) => ({
  id,
  title: `Title ${id}`,
  status,
  assignee: 'linus',
  created_at: NOW - 3 * 86400,
  link_counts: { parents: 0, children: 0 },
  comment_count: 0,
  ...over
})

const BOARD = {
  columns: [
    { name: 'todo', tasks: [t('t_todo', 'todo', { assignee: 'nick' })] },
    { name: 'blocked', tasks: [t('t_blk', 'blocked', { block_kind: 'needs_input' })] },
    { name: 'done', tasks: [t('t_done', 'done', { completed_at: NOW - 60 })] }
  ],
  now: NOW
}
const DETAIL = {
  task: { ...t('t_blk', 'blocked', { block_kind: 'needs_input', body: Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n') }) },
  comments: [{ id: 1, author: 'nick', body: 'Kuda, which region?', created_at: NOW - 600 }],
  events: [{ kind: 'blocked', payload: { reason: 'Which region gets the beta first?' }, created_at: NOW - 7200 }],
  links: { parents: ['t_todo'], children: [] },
  link_tasks: [{ id: 't_todo', title: 'Title t_todo', status: 'todo' }],
  runs: [{ id: 3, profile: 'linus', outcome: 'blocked', summary: 'Asked Kuda for the region', ended_at: NOW - 7200 }]
}

type Call = { method: string; url: string; body?: string }
let calls: Call[]
let route: (c: Call) => { status: number; body: unknown } | undefined
let record: BackendRecord

function reply(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, headers: { get: () => null }, text: async () => JSON.stringify(body) }
}

beforeEach(async () => {
  mockKeys.current = createSoftDeviceKey()
  for (const r of await backendStore.list()) await forgetBackend(r)
  calls = []
  route = () => undefined
  const id = mockKeys.current.randomBytes(12)
  await mockKeys.current.generateKey(aliasFor('transport', id), 'transport')
  record = { id, origin: ORIGIN, deviceId: 'd_1', label: 'Kuda S26', name: 'Kuda S26', profile: '', status: 'active', pairedAt: 1, fingerprint: 'x', securityLevel: 'tee', approvalKey: false }
  await backendStore.put(record)
  selection.set(id)
  globalThis.fetch = jest.fn(async (url: string, init: { method: string; body?: string }) => {
    const c = { method: init.method, url: url.replace(ORIGIN, ''), body: init.body }
    calls.push(c)
    const custom = route(c)
    if (custom) return reply(custom.status, custom.body)
    if (c.url === '/api/plugins/kanban/boards') return reply(200, { current: 'muchiround', boards: [{ slug: 'default', name: 'Default', total: 0, counts: {} }, { slug: 'muchiround', name: 'Muchiround', total: 3, counts: { blocked: 1 } }] })
    if (c.url.startsWith('/api/plugins/kanban/board?board=muchiround')) return reply(200, BOARD)
    if (c.url.startsWith('/api/plugins/kanban/board?board=default')) return reply(200, { columns: [], now: NOW })
    if (c.url.startsWith('/api/plugins/kanban/tasks/t_blk/log')) return reply(200, { content: 'worker started\nasked kuda', exists: true, truncated: false })
    if (c.url.startsWith('/api/plugins/kanban/tasks/t_blk/comments')) return reply(200, { ok: true })
    if (c.method === 'PATCH') return reply(200, { task: {} })
    if (c.url.startsWith('/api/plugins/kanban/tasks/t_blk')) return reply(200, DETAIL)
    if (c.url.startsWith('/api/plugins/kanban/tasks/t_todo')) return reply(200, { task: t('t_todo', 'todo'), links: { parents: [], children: ['t_blk'] } })
    return reply(404, {})
  }) as unknown as typeof fetch
})

describe('Board tab', () => {
  // D5: By status is a SegmentedControl (Blocked · Running · Ready · Done) instead of collapsible
  // column sections, and By assignee / Stuck moved into the filter sheet. Same views, same data.
  it('opens the current board By status on the first open segment, Done hidden until chosen', async () => {
    await render(<BoardTab />)
    expect(await screen.findByText('Title t_blk')).toBeTruthy()
    expect(screen.getByText('Needs your input · 3 days')).toBeTruthy()
    expect(screen.getByText('Muchiround · 2 open cards')).toBeTruthy()
    expect(screen.getByText('Linus · Engineering')).toBeTruthy()
    expect(screen.getByRole('tab', { name: 'Blocked, 1' }).props.accessibilityState.selected).toBe(true)
    expect(screen.getByRole('tab', { name: 'Running, 0' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: 'Ready, 1' })).toBeTruthy()
    expect(screen.queryByText('Title t_todo')).toBeNull()
    expect(screen.queryByText('Title t_done')).toBeNull()
    await fireEvent.press(screen.getByRole('tab', { name: 'Ready, 1' }))
    expect(screen.getByText('Title t_todo')).toBeTruthy()
    // An unknown profile shows its own name, with no department.
    expect(screen.getByText('nick')).toBeTruthy()
    await fireEvent.press(screen.getByRole('tab', { name: 'Done, 1' }))
    expect(screen.getByText('Title t_done')).toBeTruthy()
    await fireEvent.press(screen.getByRole('tab', { name: 'Running, 0' }))
    expect(screen.getByText('Nothing is running.')).toBeTruthy()
    // Read-only: GETs only.
    expect(calls.every((c) => c.method === 'GET')).toBe(true)
  })

  it('By assignee groups open cards; Stuck lists the blocked card with its kind and age', async () => {
    await render(<BoardTab />)
    await screen.findByText('Title t_blk')
    await fireEvent.press(screen.getByLabelText('Views and boards'))
    await fireEvent.press(screen.getByLabelText('By assignee, Open cards per agent'))
    expect(screen.getByLabelText('@linus, 1 card')).toBeTruthy()
    expect(screen.getByLabelText('@nick, 1 card')).toBeTruthy()
    expect(screen.queryByText('Title t_done')).toBeNull()
    await fireEvent.press(screen.getByLabelText('Views and boards'))
    await fireEvent.press(screen.getByLabelText(/^Stuck, /))
    expect(await screen.findByTestId('stuck-t_blk')).toBeTruthy()
    expect(screen.getByLabelText(/Title t_blk\. Needs input for 2 h/)).toBeTruthy()
    // The active-view pill goes back to By status.
    await fireEvent.press(screen.getByLabelText('Showing Stuck. Show by status'))
    expect(screen.getByRole('tab', { name: 'Blocked, 1' })).toBeTruthy()
  })

  it('board selector: lists the boards and loads the one picked', async () => {
    await render(<BoardTab />)
    await screen.findByText('Title t_blk')
    await fireEvent.press(screen.getByLabelText('Board Muchiround. Choose board'))
    await fireEvent.press(screen.getByLabelText('Default, 0 cards'))
    expect(await screen.findByText('No cards on Default yet.')).toBeTruthy()
    expect(calls.some((c) => c.url === '/api/plugins/kanban/board?board=default')).toBe(true)
  })

  it('load error with nothing cached is an error screen with Retry, never an empty board', async () => {
    boardCache.wipe(record.id)
    route = () => ({ status: 502, body: {} })
    await render(<BoardTab />)
    expect(await screen.findByText(/Couldn't reach hq\.test/)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
    expect(screen.queryByText(/No cards/)).toBeNull()
  })

  it('README A9: a backend without Kanban (404) gets the empty state, not an error, and the tab stays', async () => {
    boardCache.wipe(record.id)
    route = () => ({ status: 404, body: {} })
    await render(<BoardTab />)
    expect(await screen.findByText("Kanban isn't enabled on hq.test.")).toBeTruthy()
    expect(screen.getByRole('header', { name: 'No board on this backend' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Check again' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    expect(screen.queryByText(/No cards/)).toBeNull()
  })

  it('a failed refresh keeps the last board on screen, marked stale (AC-57)', async () => {
    const first = await render(<BoardTab />)
    await screen.findByText('Title t_blk')
    await first.unmount()
    route = () => ({ status: 502, body: {} })
    await render(<BoardTab />)
    expect(await screen.findByText(/Showing the board from/)).toBeTruthy()
    expect(screen.getByText('Title t_blk')).toBeTruthy()
  })
})

describe('Card detail', () => {
  beforeEach(() => {
    mockParams.backend = record.id
    mockParams.board = 'muchiround'
    mockParams.task = 't_blk'
  })

  it('shows the card: block reason, body collapsed after 10 lines, last run, parents, comments', async () => {
    await render(<CardScreen />)
    expect(await screen.findByText('Title t_blk')).toBeTruthy()
    expect(screen.getByText('Which region gets the beta first?')).toBeTruthy()
    expect(screen.getByTestId('card-body').props.numberOfLines).toBe(10)
    await fireEvent.press(screen.getByRole('button', { name: 'Show more' }))
    expect(screen.getByTestId('card-body').props.numberOfLines).toBeUndefined()
    expect(screen.getByText('Asked Kuda for the region')).toBeTruthy()
    expect(screen.getByLabelText('Title t_todo, Todo')).toBeTruthy()
    expect(screen.getByText('Kuda, which region?')).toBeTruthy()
    // The worker log isn't read until Details is opened.
    expect(calls.some((c) => c.url.includes('/log'))).toBe(false)
    await fireEvent.press(screen.getByLabelText('Details: worker log'))
    expect(await screen.findByText(/asked kuda/)).toBeTruthy()
    expect(calls.find((c) => c.url.includes('/log'))?.url).toBe('/api/plugins/kanban/tasks/t_blk/log?tail=65536&board=muchiround')
  })

  it('Answer and unblock: needs a comment, then posts "Decision via HQ" and PATCHes status ready', async () => {
    await render(<CardScreen />)
    await screen.findByText('Title t_blk')
    const primary = screen.getByRole('button', { name: 'Answer and unblock' })
    expect(primary.props.accessibilityState.disabled).toBe(true)
    await fireEvent.changeText(screen.getByLabelText('Your answer'), 'A: Harare only')
    calls = []
    await fireEvent.press(screen.getByRole('button', { name: 'Answer and unblock' }))
    expect(await screen.findByText('Answered and unblocked.')).toBeTruthy()
    const writes = calls.filter((c) => c.method !== 'GET')
    expect(writes.map((c) => [c.method, c.url])).toEqual([
      ['POST', '/api/plugins/kanban/tasks/t_blk/comments?board=muchiround'],
      ['PATCH', '/api/plugins/kanban/tasks/t_blk?board=muchiround']
    ])
    const comment = JSON.parse(writes[0].body ?? '{}') as { body: string; author: string }
    expect(comment.author).toBe('hq')
    expect(comment.body).toMatch(/^Decision via HQ \(Kuda S26, \d{4}-\d\d-\d\d \d\d:\d\d:\d\dZ\): A: Harare only$/)
    expect(writes[1].body).toBe('{"status":"ready"}')
  })

  it('Comment only posts a comment and leaves the card blocked', async () => {
    await render(<CardScreen />)
    await screen.findByText('Title t_blk')
    await fireEvent.changeText(screen.getByLabelText('Your answer'), 'Thinking about it')
    calls = []
    await fireEvent.press(screen.getByRole('button', { name: 'Comment only' }))
    expect(await screen.findByText('Comment posted.')).toBeTruthy()
    const writes = calls.filter((c) => c.method !== 'GET')
    expect(writes).toHaveLength(1)
    expect(JSON.parse(writes[0].body ?? '{}')).toEqual({ body: 'Thinking about it\n\n— via HQ (Kuda S26)', author: 'hq' })
  })

  it('a card unblocked elsewhere first: nothing is posted', async () => {
    await render(<CardScreen />)
    await screen.findByText('Title t_blk')
    await fireEvent.changeText(screen.getByLabelText('Your answer'), 'B')
    route = (c) => (c.method === 'GET' && c.url.startsWith('/api/plugins/kanban/tasks/t_blk?') ? { status: 200, body: { ...DETAIL, task: { ...DETAIL.task, status: 'ready' } } } : undefined)
    calls = []
    await fireEvent.press(screen.getByRole('button', { name: 'Answer and unblock' }))
    expect(await screen.findByText('Already moved to Ready elsewhere. Nothing posted.')).toBeTruthy()
    expect(calls.filter((c) => c.method !== 'GET')).toEqual([])
  })

  it('a failed unblock after the comment went through offers Retry that only unblocks', async () => {
    await render(<CardScreen />)
    await screen.findByText('Title t_blk')
    await fireEvent.changeText(screen.getByLabelText('Your answer'), 'A')
    route = (c) => (c.method === 'PATCH' ? { status: 502, body: {} } : undefined)
    await fireEvent.press(screen.getByRole('button', { name: 'Answer and unblock' }))
    expect(await screen.findByText(/The comment is posted, but the card is still blocked/)).toBeTruthy()
    route = () => undefined
    calls = []
    await fireEvent.press(screen.getByRole('button', { name: 'Retry unblock' }))
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true))
    expect(calls.filter((c) => c.method === 'POST')).toEqual([])
    await act(async () => undefined)
  })
})
