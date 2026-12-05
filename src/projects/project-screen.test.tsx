/**
 * D9 the project screen (HQ v2 chats spec C.6, AC-P16, AC-P17 entry, AC-P19 menu, HQ-RS-13 pinned
 * menu). Rows come from the fake connector's `GET projects/{id}/chats`; the store runs for real.
 * Skeleton, empty (with New chat), load error with Retry and the offline cached copy marked stale
 * are separate states.
 */
import { act, fireEvent, render, screen } from '@testing-library/react-native'

import ProjectScreen from '../../app/project/[backend]/[id]'
import { backendStore, forgetBackend } from '../backends'
import type { BackendRecord } from '../backends/store'
import type { ProfileSummary } from '../chat/api'
import type { HeldRequest } from '../chat/requests'
import { aliasFor } from '../pairing/key-api'
import { createSoftDeviceKey, type SoftDeviceKey } from '../testing/soft-device-key'
import { projectsStore } from './index'
import type { ProjectsApi } from './store'

const A = 'prj_AAAAAAAAAAAAAAAAAAAAAA'
const mockKeys: { current: SoftDeviceKey } = { current: createSoftDeviceKey() }
const mockStore = new Map<string, string>()
const mockPush = jest.fn()
const mockParams: { backend: string; id: string } = { backend: '', id: A }
const NOW = Date.now()
const S = (min: number) => (NOW - min * 60_000) / 1000

const profiles: ProfileSummary[] = [
  {
    name: 'nick',
    displayName: 'Nick',
    description: '',
    isDefault: true,
    model: '',
    botChat: null
  },
  {
    name: 'linus',
    displayName: 'Linus',
    description: '',
    isDefault: false,
    model: '',
    botChat: null
  }
]

const mockLive = (() => {
  let reqs: HeldRequest[] = []
  const listeners = new Set<() => void>()
  return {
    conn: {
      current: { state: 'open', detail: '', attempt: 0 },
      onStatus: () => () => undefined,
      start: () => undefined
    },
    liveSessions: new Map<string, { id: string; storedId: string; title: string }>(),
    requests: {
      subscribe: (fn: () => void) => (listeners.add(fn), () => listeners.delete(fn)),
      all: () => reqs,
      set(next: HeldRequest[]) {
        reqs = next
        listeners.forEach((fn) => fn())
      }
    }
  }
})()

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
jest.mock('expo-router', () => ({
  router: {
    replace: jest.fn(),
    push: (...a: unknown[]) => mockPush(...a),
    back: jest.fn(),
    setParams: jest.fn()
  },
  Stack: { Screen: () => null },
  useLocalSearchParams: () => mockParams
}))
jest.mock('expo-secure-store', () => ({
  getItemAsync: async (k: string) => mockStore.get(k) ?? null,
  setItemAsync: async (k: string, v: string) => void mockStore.set(k, v),
  deleteItemAsync: async (k: string) => void mockStore.delete(k)
}))
jest.mock('../chat/runtime', () => ({
  liveFor: () => mockLive,
  useLinkStatus: () => mockLive.conn.current
}))
jest.mock('../home/use-home-chats', () => ({
  useHomeChats: () => ({
    profiles,
    labelOf: (p: { displayName: string }) => p.displayName,
    status: new Map(),
    sessions: [],
    everySession: [],
    filter: ''
  })
}))

function memCache() {
  const files = new Map<string, string>()
  return {
    files,
    get: async <T,>(b: string, n: string) => (files.has(`${b}/${n}`) ? (JSON.parse(files.get(`${b}/${n}`)!) as T) : null),
    set: async (b: string, n: string, v: unknown) => void files.set(`${b}/${n}`, JSON.stringify(v)),
    remove: async (b: string, n: string) => void files.delete(`${b}/${n}`)
  }
}

const row = (id: string, profile: string, source: string, min: number, title: string) => ({
  id,
  profile,
  title,
  preview: `Preview ${id}`,
  started_at: S(min),
  last_active: S(min),
  message_count: 2,
  source,
  archived: false
})
const server = {
  chats: [] as ReturnType<typeof row>[],
  failChats: false,
  calls: 0
}
const api = {
  projects: async () => ({
    projects: [
      {
        id: A,
        name: 'HQ',
        emoji: '',
        color: 'teal',
        archived: false,
        rev: 1,
        created_at: 1,
        updated_at: 1,
        member_count: server.chats.length
      }
    ],
    members: server.chats.map((c) => ({
      kind: 'session',
      profile: c.profile,
      member_id: c.id,
      project_id: A
    })),
    limits: {}
  }),
  projectChats: async () => {
    server.calls += 1
    if (server.failChats) throw new TypeError('Network request failed')
    return { chats: server.chats, next: null }
  },
  createProject: async () => ({}),
  updateProject: async () => ({}),
  deleteProject: async () => ({}),
  setMembership: async () => ({ member: null, previous_project_id: null })
} as unknown as ProjectsApi

let record: BackendRecord
let cache: ReturnType<typeof memCache>

beforeEach(async () => {
  mockStore.clear()
  mockPush.mockReset()
  mockLive.requests.set([])
  mockLive.liveSessions.clear()
  Object.assign(server, { chats: [], failChats: false, calls: 0 })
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
  mockParams.backend = id
  cache = memCache()
  projectsStore.configure({
    api: () => api,
    cache,
    clientRef: () => 'ref_0123456789abcdef'
  })
  globalThis.fetch = jest.fn(async () => ({
    ok: false,
    status: 404,
    headers: { get: () => null },
    text: async () => '{}'
  })) as unknown as typeof fetch
})

async function renderProject() {
  const view = await render(<ProjectScreen />)
  await screen.findByTestId('project-title')
  await act(async () => undefined)
  await act(async () => undefined)
  return view
}

describe('the project screen (AC-P16)', () => {
  it('header (mark, name, count, faces), Conversations newest first, one folded Automations row', async () => {
    server.chats = [row('h-1', 'linus', 'hq', 50, 'Deploy'), row('h-2', 'nick', 'hq', 5, 'Brief'), row('c-1', 'nick', 'cron', 20, 'Nightly')]
    await renderProject()
    expect(screen.getByTestId('project-title')).toHaveTextContent('HQ')
    expect(screen.getByTestId('project-meta')).toHaveTextContent('2 chats · 1 automation') // D9 QA polish 3 (was '3 chats')
    expect(screen.getByLabelText('Agents: Linus, Nick')).toBeTruthy()
    const ids = screen.queryAllByTestId(/^project-chat-/).map((n) => n.props.testID)
    expect(ids).toEqual(['project-chat-h-2', 'project-chat-h-1'])
    await fireEvent.press(screen.getByTestId('chat-automations'))
    expect(mockPush).toHaveBeenCalledWith({
      pathname: '/automations/[backend]',
      params: { backend: record.id, profile: '', project: A }
    })
  })

  it('empty state with New chat; New chat opens the agent picker and starts a chat in the project (AC-P17)', async () => {
    await renderProject()
    expect(screen.getByTestId('project-empty')).toBeTruthy()
    expect(screen.getByText('Long-press any chat and choose Move to project, or start one here.')).toBeTruthy()
    await fireEvent.press(screen.getByTestId('project-new-chat'))
    await fireEvent.press(screen.getByTestId('project-new-linus'))
    expect(mockPush).toHaveBeenCalledWith({
      pathname: '/chat/[backend]/[session]',
      params: {
        backend: record.id,
        session: 'new',
        profile: 'linus',
        project: A
      }
    })
  })

  it('a load error shows Retry, never the empty state; Retry loads again', async () => {
    server.failChats = true
    await renderProject()
    expect(screen.getByTestId('project-error')).toBeTruthy()
    expect(screen.queryByTestId('project-empty')).toBeNull()
    server.failChats = false
    server.chats = [row('h-1', 'linus', 'hq', 5, 'Deploy')]
    await fireEvent.press(screen.getByTestId('project-retry'))
    for (let i = 0; i < 3; i++) await act(async () => undefined)
    expect(screen.getByTestId('project-chat-h-1')).toBeTruthy()
  })

  it('offline with a cached page: shows it marked stale', async () => {
    // What an earlier visit left in the encrypted cache (AC-P23 item 3).
    await cache.set(record.id, `projects.chats.${A}`, {
      page: { chats: [row('h-1', 'linus', 'hq', 5, 'Deploy')], next: null },
      at: NOW - 3600_000
    })
    server.failChats = true
    await renderProject()
    expect(screen.getByTestId('project-stale')).toBeTruthy()
    expect(screen.getByTestId('project-chat-h-1')).toBeTruthy()
  })

  it('waiting band: a copy of the open requests of this project’s chats only', async () => {
    server.chats = [row('h-1', 'linus', 'hq', 5, 'Deploy')]
    mockLive.liveSessions.set('live-1', {
      id: 'live-1',
      storedId: 'h-1',
      title: 'Deploy'
    })
    mockLive.liveSessions.set('live-2', {
      id: 'live-2',
      storedId: 'other',
      title: 'Other'
    })
    const approval = (id: string, sessionId: string) =>
      ({
        id,
        kind: 'approval',
        tier: 'T1',
        sessionId,
        title: 'Approve command',
        detail: '',
        replayed: false,
        receivedAt: NOW,
        state: 'open',
        approval: {
          command: 'git push',
          truncated: false,
          description: 'Push',
          toolName: 'terminal'
        }
      }) as HeldRequest
    await renderProject()
    await act(async () => mockLive.requests.set([approval('r-1', 'live-1'), approval('r-2', 'live-2')]))
    expect(screen.getByTestId('project-waiting')).toBeTruthy()
    expect(screen.queryAllByTestId(/^project-waiting-/)).toHaveLength(1)
  })

  it('the menu: New chat, Edit, Archive, Delete; Delete names the project and its chat count', async () => {
    server.chats = [row('h-1', 'linus', 'hq', 5, 'Deploy'), row('h-2', 'nick', 'hq', 6, 'Brief')]
    await renderProject()
    await fireEvent.press(screen.getByTestId('project-menu'))
    for (const l of ['New chat', 'Edit, Name, emoji, colour and folder', 'Archive, Hide it from the strip. Its chats stay where they are.', 'Delete']) expect(screen.getByLabelText(l)).toBeTruthy()
    await fireEvent.press(screen.getByLabelText('Delete'))
    expect(screen.getByTestId('delete-project-text')).toHaveTextContent("Delete the project HQ? Its 2 chats stay in Chats. This can't be undone.")
  })

  it('a pinned device (HQ-RS-13): the menu holds New chat only', async () => {
    record = { ...record, profile: 'linus' }
    await backendStore.put(record)
    await renderProject()
    await fireEvent.press(screen.getByTestId('project-menu'))
    // The empty state's New chat pill and the menu's New chat row.
    expect(screen.getAllByLabelText('New chat')).toHaveLength(2)
    expect(screen.queryByLabelText('Delete')).toBeNull()
    expect(screen.queryByLabelText('Edit, Name, emoji, colour and folder')).toBeNull()
  })
})
