/**
 * D2.1: every scroll view under the floating NavCapsule pads its content with the D1 inset
 * (capsule + lift + bottom safe area + a breath), so the last row clears the capsule on Home,
 * Board and Briefs. The tab layout no longer pads the scene: each list scrolls under the capsule's
 * fade and owns its inset. The fade itself spans the capsule's zone only (primitives.test.tsx).
 *
 * Home's data hooks and socket are stubbed: this pins the container's layout, not its rules
 * (those are in use-needs-you / use-home-chats and src/decisions/*.test.ts).
 */
import { render, screen } from '@testing-library/react-native'
import { StyleSheet } from 'react-native'

import BoardTab from '../../app/(tabs)/board'
import HomeTab from '../../app/(tabs)/home'
import OpsTab from '../../app/(tabs)/ops'
import { backendStore, forgetBackend, selection } from '../backends'
import type { BackendRecord } from '../backends/store'
import { aliasFor } from '../pairing/key-api'
import { createSoftDeviceKey, type SoftDeviceKey } from '../testing/soft-device-key'
import { navCapsuleInset } from '../ui/nav-capsule'

const SAFE_BOTTOM = 24
const mockKeys: { current: SoftDeviceKey } = { current: createSoftDeviceKey() }
const mockRouter = { replace: jest.fn(), push: jest.fn(), back: jest.fn() }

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
    get router() {
      return mockRouter
    },
    Stack: { Screen: () => null },
    useLocalSearchParams: () => ({}),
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
// Home: no socket, and fixed models for Needs you and Chats.
jest.mock('../chat/runtime', () => {
  const conn = { current: { state: 'open', detail: '', attempt: 0 }, onStatus: () => () => undefined, start: () => undefined }
  return { liveFor: () => ({ conn }), useLinkStatus: () => conn.current }
})
jest.mock('../ui/compat-gate', () => ({ useBackendCompat: () => ({ state: 'checking' }), CompatMessage: () => null }))
jest.mock('./use-needs-you', () => ({
  useNeedsYou: () => ({
    now: Date.now(),
    count: 0,
    today: 0,
    refresh: async () => undefined,
    combined: { high: [], other: [], offers: [] },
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
    reg: new Map()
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
    sessions: [{ id: 's1', profile: 'linus', title: 'Last row', preview: '', lastActive: 0 }],
    shown: [{ id: 's1', profile: 'linus', title: 'Last row', preview: '', lastActive: 0 }],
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

const ORIGIN = 'https://hq.test'
const NOW = Math.floor(Date.now() / 1000)
const BOARD = { columns: [{ name: 'todo', tasks: [{ id: 't_1', title: 'A card', status: 'todo', assignee: 'linus', created_at: NOW - 60, link_counts: { parents: 0, children: 0 }, comment_count: 0 }] }], now: NOW }

function reply(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, headers: { get: () => null }, text: async () => JSON.stringify(body) }
}

beforeEach(async () => {
  mockKeys.current = createSoftDeviceKey()
  for (const r of await backendStore.list()) await forgetBackend(r)
  const id = mockKeys.current.randomBytes(12)
  await mockKeys.current.generateKey(aliasFor('transport', id), 'transport')
  const record: BackendRecord = { id, origin: ORIGIN, deviceId: 'd_1', label: 'Kuda S26', name: 'Kuda S26', profile: '', status: 'active', pairedAt: 1, fingerprint: 'x', securityLevel: 'tee', approvalKey: false }
  await backendStore.put(record)
  selection.set(id)
  globalThis.fetch = jest.fn(async (url: string) => {
    const path = url.replace(ORIGIN, '')
    if (path === '/api/plugins/kanban/boards') return reply(200, { current: 'default', boards: [{ slug: 'default', name: 'Default', total: 1, counts: {} }] })
    if (path.startsWith('/api/plugins/kanban/board?board=default')) return reply(200, BOARD)
    return reply(404, {})
  }) as unknown as typeof fetch
})

const bottomOf = (testID: string) => StyleSheet.flatten(screen.getByTestId(testID).props.contentContainerStyle).paddingBottom

describe('NavCapsule content inset (D2.1)', () => {
  const inset = navCapsuleInset(SAFE_BOTTOM)

  it('is capsule + lift + safe area + a breath', () => {
    expect(inset).toBeGreaterThan(SAFE_BOTTOM + 48)
  })

  it('Home: the Needs you + Chats list', async () => {
    await render(<HomeTab />)
    await screen.findByTestId('home-list')
    expect(bottomOf('home-list')).toBe(inset)
  })

  it('Board: the board list', async () => {
    await render(<BoardTab />)
    await screen.findByText('A card')
    expect(bottomOf('board-list')).toBe(inset)
  })

  it('Briefs: the sections scroll view', async () => {
    await render(<OpsTab />)
    await screen.findByTestId('ops-scroll')
    expect(bottomOf('ops-scroll')).toBe(inset)
  })
})
