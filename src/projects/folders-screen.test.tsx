/**
 * D9b linked folders on the project screen and in Edit project (HQ v2 chats spec C.5, AC-P18,
 * AC-P19 folder part, AC-P3a, HQ-RS-9, RC-C4). Same harness as project-screen.test.tsx: the store
 * runs for real against a fake connector.
 *
 *  - New chat in a project with a folder makes a FRESH `GET projects` and hands the chat screen a
 *    plan built only from that record (cwd, label, local notice); a failed check starts nothing.
 *  - The folder picker is filled only from `GET projects/folders`; there is no path input.
 */
import fs from 'fs'
import path from 'path'

import { act, fireEvent, render, screen } from '@testing-library/react-native'

import ProjectScreen from '../../app/project/[backend]/[id]'
import { backendStore, forgetBackend } from '../backends'
import type { BackendRecord } from '../backends/store'
import type { ProfileSummary } from '../chat/api'
import type { HeldRequest } from '../chat/requests'
import { aliasFor } from '../pairing/key-api'
import { createSoftDeviceKey, type SoftDeviceKey } from '../testing/soft-device-key'
import { projectsStore } from './index'
import { takeProjectStart } from './folders'
import type { ProjectsApi } from './store'

const A = 'prj_AAAAAAAAAAAAAAAAAAAAAA'
const mockKeys: { current: SoftDeviceKey } = { current: createSoftDeviceKey() }
const mockStore = new Map<string, string>()
const mockPush = jest.fn()
const mockParams: { backend: string; id: string } = { backend: '', id: A }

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

type RawChat = { id: string; profile: string; title: string; preview: string; started_at: number; last_active: number; message_count: number; source: string; archived: boolean }
type Folder = { path: string; label: string; missing: boolean; allowed: boolean } | null
const HQ_PATH = '/home/user/work/hq'
const server = {
  chats: [] as RawChat[],
  failChats: false,
  calls: 0,
  folder: null as Folder,
  /** What the NEXT GET projects returns as the folder (simulates a change between reads). */
  freshFolder: undefined as Folder | undefined,
  failProjects: false,
  projectGets: 0,
  folders: { roots: ['work'], folders: [{ path: HQ_PATH, label: 'hq', last_commit_at: 1 }, { path: '/home/user/work/zim-platform', label: 'zim-platform', last_commit_at: 0 }] } as unknown,
  failFolders: false,
  patches: [] as unknown[],
  rev: 1
}
const api = {
  projects: async () => {
    server.projectGets += 1
    if (server.failProjects) throw new TypeError('Network request failed')
    if (server.freshFolder !== undefined) server.folder = server.freshFolder
    server.freshFolder = undefined
    return {
    projects: [
      {
        id: A,
        name: 'HQ',
        emoji: '',
        color: 'teal',
        folder: server.folder,
        archived: false,
        rev: server.rev,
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
  }
  },
  projectFolders: async () => {
    if (server.failFolders) throw new TypeError('Network request failed')
    return server.folders
  },
  projectChats: async () => {
    server.calls += 1
    if (server.failChats) throw new TypeError('Network request failed')
    return { chats: server.chats, next: null }
  },
  createProject: async () => ({}),
  updateProject: async (id: string, body: Record<string, unknown>) => {
    server.patches.push(body)
    if (typeof body.folder_path === 'string') server.folder = { path: body.folder_path, label: body.folder_path.split('/').pop()!, missing: false, allowed: true }
    if (body.folder_path === null) server.folder = null
    server.rev += 1
    return { id, name: 'HQ', emoji: '', color: 'teal', folder: server.folder, archived: false, rev: server.rev, created_at: 1, updated_at: 1, member_count: 0 }
  },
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
  Object.assign(server, { chats: [], failChats: false, calls: 0, folder: null, freshFolder: undefined, failProjects: false, projectGets: 0, failFolders: false, patches: [], rev: 1 })
  projectsStore.forget(mockParams.backend)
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


const linked = (over: Partial<NonNullable<Folder>> = {}): Folder => ({ path: HQ_PATH, label: 'hq', missing: false, allowed: true, ...over })

async function newChatWith(profile = 'linus') {
  await fireEvent.press(screen.getByTestId('project-new-chat'))
  await fireEvent.press(screen.getByTestId(`project-new-${profile}`))
  for (let i = 0; i < 3; i++) await act(async () => undefined)
}

const pushedNewChat = () => mockPush.mock.calls.filter((c) => (c[0] as { params?: { session?: string } }).params?.session === 'new')

describe('D9b project header: the folder label or what is wrong (C.5, RC-C4)', () => {
  it.each([
    [linked(), 'hq', 'Linked folder hq'],
    [linked({ path: '', allowed: false }), 'Linked folder no longer allowed', 'Linked folder no longer allowed'],
    [linked({ path: '', allowed: false, missing: true }), 'Linked folder not found', 'Linked folder not found']
  ])('%j', async (folder, text, label) => {
    server.folder = folder
    await renderProject()
    expect(screen.getByTestId('project-folder')).toHaveTextContent(text)
    expect(screen.getByLabelText(label)).toBeTruthy()
  })

  it('no folder, no folder meta', async () => {
    await renderProject()
    expect(screen.queryByTestId('project-folder')).toBeNull()
  })
})

describe('D9b New chat in a project (AC-P18, HQ-RS-9)', () => {
  it('a linked folder triggers a FRESH GET projects; the plan carries that record (cwd source) and the label', async () => {
    server.folder = linked()
    await renderProject()
    const before = server.projectGets
    await newChatWith('linus')
    expect(server.projectGets).toBe(before + 1)
    expect(pushedNewChat()).toHaveLength(1)
    // The route carries ids only; the plan is in memory and taken once.
    expect(JSON.stringify(pushedNewChat()[0])).not.toContain(HQ_PATH)
    const plan = takeProjectStart(record.id, 'linus', A)
    expect(plan?.project?.folder).toEqual(linked())
    expect(plan?.folderLabel).toBe('hq')
    expect(plan?.notice).toBeNull()
    expect(takeProjectStart(record.id, 'linus', A)).toBeNull()
  })

  it('the fresh record wins over the cached one: allowed in cache, no longer allowed now -> no cwd, local notice', async () => {
    server.folder = linked()
    await renderProject()
    server.freshFolder = linked({ path: '', allowed: false })
    await newChatWith('linus')
    const plan = takeProjectStart(record.id, 'linus', A)
    expect(plan?.project?.folder).toEqual(linked({ path: '', allowed: false }))
    expect(plan?.folderLabel).toBe('')
    expect(plan?.notice).toBe('Started without the hq folder (no longer allowed on hq.test)')
  })

  it('missing on the fresh read -> "(not found on <backend>)"', async () => {
    server.folder = linked()
    await renderProject()
    server.freshFolder = linked({ path: '', allowed: false, missing: true })
    await newChatWith('linus')
    expect(takeProjectStart(record.id, 'linus', A)?.notice).toBe('Started without the hq folder (not found on hq.test)')
  })

  it('a failed fresh GET starts nothing: "Couldn\'t check the hq folder." with Retry and Start without folder', async () => {
    server.folder = linked()
    await renderProject()
    server.failProjects = true
    await newChatWith('linus')
    expect(pushedNewChat()).toHaveLength(0)
    expect(takeProjectStart(record.id, 'linus', A)).toBeNull()
    expect(screen.getByTestId('project-folder-check-failed')).toHaveTextContent("Couldn't check the hq folder.")
    // Retry: works this time and starts in the folder.
    server.failProjects = false
    await fireEvent.press(screen.getByLabelText('Retry'))
    for (let i = 0; i < 3; i++) await act(async () => undefined)
    expect(pushedNewChat()).toHaveLength(1)
    expect(takeProjectStart(record.id, 'linus', A)?.project?.folder?.path).toBe(HQ_PATH)
  })

  it('Start without folder: starts with no project record (so no cwd) and a local notice', async () => {
    server.folder = linked()
    await renderProject()
    server.failProjects = true
    await newChatWith('linus')
    await fireEvent.press(screen.getByLabelText('Start without folder, The agent starts in its usual folder'))
    expect(pushedNewChat()).toHaveLength(1)
    const plan = takeProjectStart(record.id, 'linus', A)
    expect(plan?.project).toBeNull()
    expect(plan?.notice).toBe("Started without the hq folder (couldn't check it on hq.test)")
  })

  it('no linked folder: no extra GET, the D9 flow unchanged', async () => {
    await renderProject()
    const before = server.projectGets
    await newChatWith('linus')
    expect(server.projectGets).toBe(before)
    expect(pushedNewChat()).toHaveLength(1)
    expect(takeProjectStart(record.id, 'linus', A)?.project).toBeNull()
  })
})

describe('D9b Edit project: the folder picker (AC-P19, AC-P3a)', () => {
  const openEdit = async () => {
    await fireEvent.press(screen.getByTestId('project-menu'))
    await fireEvent.press(screen.getByLabelText('Edit, Name, emoji, colour and folder'))
  }

  it('lists only what GET projects/folders returns; picking one sends that path on Save; no path input exists', async () => {
    await renderProject()
    await openEdit()
    expect(screen.getByTestId('project-folder-row')).toHaveTextContent(/^None/)
    // Text inputs: name and emoji only. No path field anywhere.
    expect(screen.getByTestId('project-name')).toBeTruthy()
    await fireEvent.press(screen.getByTestId('project-folder-row'))
    for (let i = 0; i < 2; i++) await act(async () => undefined)
    expect(screen.queryAllByTestId(/^folder-option-/).map((n) => n.props.testID)).toEqual(['folder-option-hq', 'folder-option-zim-platform'])
    expect(screen.queryByTestId('project-name')).toBeNull() // the picker holds no input at all
    await fireEvent.press(screen.getByTestId('folder-option-hq'))
    expect(screen.getByTestId('project-folder-row')).toHaveTextContent(/^hq/)
    await fireEvent.press(screen.getByTestId('project-save'))
    for (let i = 0; i < 3; i++) await act(async () => undefined)
    expect(server.patches).toEqual([{ if_rev: 1, name: 'HQ', emoji: '', color: 'teal', folder_path: HQ_PATH }])
  })

  it('unlinking sends folder_path null; an untouched folder sends no folder_path', async () => {
    server.folder = linked()
    await renderProject()
    await openEdit()
    await fireEvent.press(screen.getByTestId('project-save'))
    for (let i = 0; i < 3; i++) await act(async () => undefined)
    expect(server.patches[0]).not.toHaveProperty('folder_path')
    await openEdit()
    await fireEvent.press(screen.getByTestId('project-folder-row'))
    for (let i = 0; i < 2; i++) await act(async () => undefined)
    await fireEvent.press(screen.getByLabelText('No linked folder'))
    await fireEvent.press(screen.getByTestId('project-save'))
    for (let i = 0; i < 3; i++) await act(async () => undefined)
    expect(server.patches[1]).toMatchObject({ folder_path: null })
  })

  it('empty roots (A-2 default): says no folder can be linked yet', async () => {
    server.folders = { roots: [], folders: [] }
    await renderProject()
    await openEdit()
    await fireEvent.press(screen.getByTestId('project-folder-row'))
    for (let i = 0; i < 2; i++) await act(async () => undefined)
    expect(screen.getByTestId('folder-picker-no-roots')).toHaveTextContent(/^No folders can be linked on hq.test yet\./)
    expect(screen.queryAllByTestId(/^folder-option-/)).toHaveLength(0)
  })

  it('roots but no repos, and a load error with Retry are separate states', async () => {
    server.folders = { roots: ['work'], folders: [] }
    await renderProject()
    await openEdit()
    await fireEvent.press(screen.getByTestId('project-folder-row'))
    for (let i = 0; i < 2; i++) await act(async () => undefined)
    expect(screen.getByTestId('folder-picker-none')).toHaveTextContent('No git folders found in work.')
    await fireEvent.press(screen.getByLabelText('No linked folder'))
    server.failFolders = true
    await fireEvent.press(screen.getByTestId('project-folder-row'))
    for (let i = 0; i < 2; i++) await act(async () => undefined)
    expect(screen.getByTestId('folder-picker-error')).toBeTruthy()
    server.failFolders = false
    expect(screen.queryByTestId('folder-picker-none')).toBeNull()
    await fireEvent.press(screen.getByTestId('folder-picker-retry'))
    for (let i = 0; i < 2; i++) await act(async () => undefined)
    expect(screen.queryByTestId('folder-picker-error')).toBeNull()
    expect(screen.getByTestId('folder-picker-none')).toBeTruthy()
  })

  it('a pinned device has no Edit, so no folder picker (HQ-RS-13)', async () => {
    record = { ...record, profile: 'linus' }
    await backendStore.put(record)
    await renderProject()
    await fireEvent.press(screen.getByTestId('project-menu'))
    expect(screen.queryByLabelText('Edit, Name, emoji, colour and folder')).toBeNull()
    expect(screen.queryByTestId('project-folder-row')).toBeNull()
  })
})

describe('D9b no path input anywhere (AC-P19)', () => {
  it('the projects UI has exactly two text inputs (name, emoji) and none takes a path', () => {
    const src = fs.readFileSync(path.join(__dirname, 'project-view.tsx'), 'utf8')
    const inputs = src.match(/<TextInput[\s\S]*?\/>/g) ?? []
    expect(inputs).toHaveLength(2)
    expect(inputs.map((i) => /accessibilityLabel="([^"]+)"/.exec(i)?.[1])).toEqual(['Project name', 'Project emoji, optional'])
    const screenSrc = fs.readFileSync(path.join(__dirname, '../../app/project/[backend]/[id].tsx'), 'utf8')
    expect(screenSrc).not.toMatch(/TextInput/)
  })
})
