/**
 * D9 (HQ v2 chats spec Part C) on the real Home container: the Projects strip (AC-P12), project
 * tags (AC-P13), Move to project with Undo (AC-P15), New project from the new-chat menu (C.6),
 * and the Projects search group (AC-P21). Same harness as home-d8.test.tsx; the projects store
 * runs for real against a fake connector.
 */
import { act, fireEvent, render, screen } from '@testing-library/react-native'

import HomeTab from '../../app/(tabs)/home'
import { backendStore, forgetBackend, selection } from '../backends'
import type { BackendRecord } from '../backends/store'
import type { ProfileSummary } from '../chat/api'
import type { InboxEntry } from '../decisions/inbox'
import { aliasFor } from '../pairing/key-api'
import { createSoftDeviceKey, type SoftDeviceKey } from '../testing/soft-device-key'
import { chatMarks } from '../home/chat-marks'
import type { HomeSession } from '../home/model'
import { projectsStore } from './index'
import type { ProjectsApi } from './store'

const mockKeys: { current: SoftDeviceKey } = { current: createSoftDeviceKey() }
const mockStore = new Map<string, string>()
const mockNeeds: { high: InboxEntry[]; other: InboxEntry[]; count: number } = {
  high: [],
  other: [],
  count: 0
}
const mockPush = jest.fn()
const NOW = Date.now()
const S = (min: number) => (NOW - min * 60_000) / 1000

const profiles: ProfileSummary[] = [
  {
    name: 'nick',
    displayName: 'Nick',
    description: '',
    isDefault: true,
    model: '',
    botChat: { id: 'bot-nick', title: 'Bot Chat' }
  },
  {
    name: 'linus',
    displayName: 'Linus',
    description: '',
    isDefault: false,
    model: '',
    botChat: null
  },
  {
    name: 'meredith',
    displayName: 'Meredith',
    description: '',
    isDefault: false,
    model: '',
    botChat: null
  }
]
const sess = (id: string, profile: string, source: string | undefined, min: number, title = `Title ${id}`): HomeSession => {
  const r: HomeSession = {
    id,
    profile,
    title,
    preview: `Preview ${id}`,
    startedAt: S(min),
    lastActive: S(min),
    messageCount: 2
  }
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
  const proxy = new Proxy(
    {},
    {
      get: (_t, prop: string) => (mockKeys.current as unknown as Record<string, unknown>)[prop]
    }
  )
  return { ...actual, hardwareDeviceKey: proxy }
})
jest.mock('react-native-safe-area-context', () => {
  const { View } = jest.requireActual('react-native')
  return {
    SafeAreaView: View,
    useSafeAreaInsets: () => ({ top: 0, bottom: 24, left: 0, right: 0 })
  }
})
jest.mock('expo-router', () => {
  const { useEffect } = jest.requireActual('react')
  return {
    router: {
      replace: jest.fn(),
      push: (...a: unknown[]) => mockPush(...a),
      back: jest.fn()
    },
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
  const conn = {
    current: { state: 'open', detail: '', attempt: 0 },
    onStatus: () => () => undefined,
    start: () => undefined
  }
  return { liveFor: () => ({ conn }), useLinkStatus: () => conn.current }
})
jest.mock('../ui/compat-gate', () => ({
  useBackendCompat: () => ({ state: 'checking' }),
  CompatMessage: () => null
}))
jest.mock('../home/use-needs-you', () => ({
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
    d: {
      kanbanFailed: {},
      kanbanStaleAt: null,
      backendId: '',
      kanbanError: ''
    },
    unreachable: [],
    remotes: {},
    view: { snoozed: 0 },
    activeCount: 1,
    byId: new Map(),
    reg: new Map(),
    open: () => undefined
  })
}))
jest.mock('../home/use-home-chats', () => ({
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

let record: BackendRecord

beforeEach(async () => {
  mockStore.clear()
  mockPush.mockReset()
  Object.assign(mockChats, {
    sessions: SESSIONS,
    status: new Map(),
    query: '',
    filter: ''
  })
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
  record = {
    id,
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
  await backendStore.put(record)
  selection.set(id)
  mockServer.reset()
  projectsStore.configure({
    api: () => mockServer.api,
    cache: memCache(),
    clientRef: () => 'ref_0123456789abcdef'
  })
  globalThis.fetch = jest.fn(async () => ({
    ok: false,
    status: 404,
    headers: { get: () => null },
    text: async () => '{}'
  })) as unknown as typeof fetch
})

const A = 'prj_AAAAAAAAAAAAAAAAAAAAAA'
const B = 'prj_BBBBBBBBBBBBBBBBBBBBBB'
const proj = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  emoji: '',
  color: 'blue',
  archived: false,
  rev: 1,
  created_at: 1,
  updated_at: 1,
  member_count: 0,
  ...extra
})

function memCache() {
  const files = new Map<string, string>()
  return {
    get: async <T,>(b: string, n: string) => (files.has(`${b}/${n}`) ? (JSON.parse(files.get(`${b}/${n}`)!) as T) : null),
    set: async (b: string, n: string, v: unknown) => void files.set(`${b}/${n}`, JSON.stringify(v)),
    remove: async (b: string, n: string) => void files.delete(`${b}/${n}`)
  }
}

const mockServer = {
  projects: [] as ReturnType<typeof proj>[],
  members: [] as {
    kind: string
    profile: string
    member_id: string
    project_id: string
  }[],
  reset() {
    this.projects = []
    this.members = []
  },
  api: {
    projects: async () => ({
      projects: mockServer.projects.filter((p) => !p.archived),
      members: mockServer.members,
      limits: { active: 30, total: 100, members: 2000 }
    }),
    createProject: async (body: { name: string }) => {
      const p = proj('prj_NNNNNNNNNNNNNNNNNNNNNN', body.name)
      mockServer.projects.push(p)
      return p
    },
    updateProject: async () => ({}),
    deleteProject: async () => ({}),
    setMembership: async (body: { profile: string; member_id: string; project_id: string | null }) => {
      const prev = mockServer.members.find((m) => m.profile === body.profile && m.member_id === body.member_id)
      mockServer.members = mockServer.members.filter((m) => m !== prev)
      if (body.project_id)
        mockServer.members.push({
          kind: 'session',
          ...body,
          project_id: body.project_id
        })
      return {
        member: body.project_id ? body : null,
        previous_project_id: prev?.project_id ?? null
      }
    },
    projectChats: async () => ({ chats: [], next: null })
  } as unknown as ProjectsApi
}

async function renderHome() {
  const view = await render(<HomeTab />)
  await screen.findByTestId('needs-you')
  await act(async () => undefined)
  await act(async () => undefined)
  return view
}

const order = () =>
  screen
    .queryAllByTestId(/^(chat-|projects-strip$)/)
    .map((n) => n.props.testID as string)
    .filter((id) => !id.startsWith('chat-automations-') && id !== 'chat-off')

describe('the Projects strip (AC-P12)', () => {
  it('is absent before the first project exists', async () => {
    await renderHome()
    expect(screen.queryByTestId('projects-strip')).toBeNull()
  })

  it('sits between the pinned rows and the Automations row; waiting first; last chip is All projects', async () => {
    mockServer.projects = [proj(A, 'HQ', { member_count: 1 }), proj(B, 'Zim platform', { member_count: 1 })]
    mockServer.members = [
      { kind: 'session', profile: 'linus', member_id: 'h-1', project_id: A },
      { kind: 'session', profile: 'meredith', member_id: 't-1', project_id: B }
    ]
    mockChats.status = new Map([['t-1', 'waiting']])
    await chatMarks.pin(record.id, 'cr-1')
    await renderHome()
    expect(order()).toEqual(['chat-pinned', 'chat-cr-1', 'projects-strip', 'chat-automations', 'chat-h-1', 'chat-t-1'])
    const chips = screen.queryAllByTestId(/^project-chip-prj_[A-Z]+$/).map((n) => n.props.testID)
    expect(chips).toEqual([`project-chip-${B}`, `project-chip-${A}`])
    expect(screen.getByTestId(`project-chip-${B}`).props.accessibilityLabel).toBe('Zim platform project, 1 chat, 1 waiting on you')
    expect(screen.getByTestId(`project-chip-waiting-${B}`)).toHaveTextContent('1')
    expect(screen.getByTestId('projects-all').props.accessibilityLabel).toBe('All projects')
    await fireEvent.press(screen.getByTestId(`project-chip-${A}`))
    expect(mockPush).toHaveBeenCalledWith({
      pathname: '/project/[backend]/[id]',
      params: { backend: record.id, id: A }
    })
  })
})

describe('project tags (AC-P13)', () => {
  it('a filed Conversation shows the tag; position unchanged; archived projects show none', async () => {
    mockServer.projects = [proj(A, 'A very long project name indeed')]
    mockServer.members = [{ kind: 'session', profile: 'linus', member_id: 'h-1', project_id: A }]
    await renderHome()
    const row = screen.getByTestId('chat-h-1')
    expect(row.props.accessibilityLabel).toMatch(/\. A very long project name indeed project$/)
    expect(screen.getAllByTestId('row-project-tag')).toHaveLength(1)
    expect(screen.getByTestId('chat-t-1').props.accessibilityLabel).not.toMatch(/project$/)
    expect(order()).toEqual(['chat-pinned', 'projects-strip', 'chat-automations', 'chat-h-1', 'chat-t-1'])
  })
})

describe('Move to project (AC-P15)', () => {
  it('long-press offers it; the sheet ticks the current one; a move toasts with Undo that restores', async () => {
    mockServer.projects = [proj(A, 'HQ'), proj(B, 'Zim')]
    mockServer.members = [{ kind: 'session', profile: 'linus', member_id: 'h-1', project_id: A }]
    await renderHome()
    await fireEvent(screen.getByTestId('chat-h-1'), 'accessibilityAction', {
      nativeEvent: { actionName: 'longpress' }
    })
    await fireEvent.press(screen.getByLabelText('Move to project…'))
    expect(screen.getByTestId(`move-to-${A}`).props.accessibilityLabel).toBe('HQ, 0 chats, selected')
    expect(screen.getByLabelText('No project')).toBeTruthy()
    expect(screen.getByLabelText('New project…')).toBeTruthy()
    await fireEvent.press(screen.getByTestId(`move-to-${B}`))
    await act(async () => undefined)
    expect(mockServer.members).toEqual([{ kind: 'session', profile: 'linus', member_id: 'h-1', project_id: B }])
    expect(screen.getByText('Moved to Zim')).toBeTruthy()
    await fireEvent.press(screen.getByText('Undo'))
    await act(async () => undefined)
    expect(mockServer.members).toEqual([{ kind: 'session', profile: 'linus', member_id: 'h-1', project_id: A }])
  })

  it('is not offered while Projects are unavailable (no routes yet)', async () => {
    projectsStore.configure({
      api: () =>
        ({
          ...mockServer.api,
          projects: async () => Promise.reject(new (jest.requireActual('../backends/client').BackendHttpError)(404, ''))
        }) as ProjectsApi,
      cache: memCache(),
      clientRef: () => 'ref_0123456789abcdef'
    })
    await renderHome()
    await fireEvent(screen.getByTestId('chat-h-1'), 'longPress')
    expect(screen.queryByLabelText('Move to project…')).toBeNull()
  })

  it('"New project…" from the Move sheet makes the project and files the chat there', async () => {
    mockServer.projects = [proj(A, 'HQ')]
    await renderHome()
    await fireEvent(screen.getByTestId('chat-t-1'), 'longPress')
    await fireEvent.press(screen.getByLabelText('Move to project…'))
    await fireEvent.press(screen.getByLabelText('New project…'))
    await fireEvent.changeText(screen.getByTestId('project-name'), '  Launch  ')
    await fireEvent.press(screen.getByTestId('project-save'))
    await act(async () => undefined)
    expect(mockServer.projects.map((p) => p.name)).toEqual(['HQ', 'Launch'])
    expect(mockServer.members).toEqual([
      {
        kind: 'session',
        profile: 'meredith',
        member_id: 't-1',
        project_id: 'prj_NNNNNNNNNNNNNNNNNNNNNN'
      }
    ])
  })

  it('a duplicate name is refused on the phone with the C.3 line', async () => {
    mockServer.projects = [proj(A, 'HQ')]
    await renderHome()
    await fireEvent(screen.getByTestId('chat-t-1'), 'longPress')
    await fireEvent.press(screen.getByLabelText('Move to project…'))
    await fireEvent.press(screen.getByLabelText('New project…'))
    await fireEvent.changeText(screen.getByTestId('project-name'), 'hq')
    await fireEvent.press(screen.getByTestId('project-save'))
    expect(screen.getByTestId('project-form-error')).toHaveTextContent('A project called hq already exists')
  })
})

describe('search (AC-P21)', () => {
  it('project names show as a "Projects" group above the chat groups; filed chats still found by title', async () => {
    mockServer.projects = [proj(A, 'Preview work')]
    mockServer.members = [{ kind: 'session', profile: 'linus', member_id: 'h-1', project_id: A }]
    mockChats.query = 'preview'
    await renderHome()
    await fireEvent.press(screen.getByTestId('home-search'))
    const labels = screen.queryAllByRole('header').map((n) => n.props.accessibilityLabel)
    expect(labels.indexOf('Projects, 1')).toBeGreaterThanOrEqual(0)
    expect(labels.indexOf('Projects, 1')).toBeLessThan(labels.indexOf('Conversations, 2'))
    expect(screen.getByTestId(`search-project-${A}`)).toBeTruthy()
    expect(screen.getByTestId('chat-h-1')).toBeTruthy()
  })
})
