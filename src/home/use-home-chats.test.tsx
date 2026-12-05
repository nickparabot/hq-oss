/**
 * D7b: the pinned agent row's live state per profile. The real gateway's `session.active_list`
 * ignores `profile` and returns every live session of its process with no profile on the rows
 * (hermes-agent tui_gateway/methods_session.py, SessionActiveItem). The mock transport here does
 * exactly that, so a hook that trusts `profile` paints every face with every agent's state.
 */
import { act, renderHook, waitFor } from '@testing-library/react-native'

import type { BackendRecord } from '../backends/store'
import type { Live } from '../chat/runtime'
import { summaryLine } from './home-view'
import { useHomeChats } from './use-home-chats'

const mockRecordNote = jest.fn()

jest.mock('expo-router', () => ({ router: { push: jest.fn() }, useFocusEffect: () => undefined }))
jest.mock('../backends', () => ({ backendName: () => 'agentbox', registry: { patch: () => undefined } }))
jest.mock('../ui/backend-switcher', () => ({ useRegistry: () => new Map() }))
jest.mock('../diagnostics', () => ({ recordNote: (...a: unknown[]) => mockRecordNote(...a) }))

type Row = { session_key: string; id: string; status: string }

function fakeLive(activeRows: Row[], known: { storedId: string; profile: string }[] = []) {
  const calls: { method: string; params: Record<string, unknown> }[] = []
  const stored: Record<string, string[]> = { linus: ['s-linus'], nick: ['s-nick'], meredith: ['s-meredith'] }
  const transport = {
    request: jest.fn(async (method: string, params: Record<string, unknown> = {}) => {
      calls.push({ method, params })
      if (method === 'profiles.list') {
        return { profiles: [{ name: 'nick', is_default: true }, { name: 'linus' }, { name: 'meredith' }] }
      }
      if (method === 'session.list') {
        const ids = stored[String(params.profile)] ?? []
        return { sessions: ids.map((id, i) => ({ id, title: id, started_at: 100 + i })) }
      }
      // Like the real gateway: every live session in the process, whatever `profile` says.
      if (method === 'session.active_list') return { sessions: activeRows }
      throw new Error(`unexpected ${method}`)
    })
  }
  const sessions = new Map(known.map((k) => [`s:${k.storedId}`, { profile: k.profile, current: { storedId: k.storedId } }]))
  const live = { transport, conn: { isOpen: true, onReady: () => () => undefined }, sessions } as unknown as Live
  return { live, calls }
}

const record = { id: 'b1', origin: 'https://agentbox', displayName: 'agentbox', status: 'active' } as unknown as BackendRecord

const ROWS: Row[] = [
  { session_key: 's-linus', id: 'live-1', status: 'working' },
  { session_key: 's-nick', id: 'live-2', status: 'waiting' }
]

async function loaded(live: Live) {
  const hook = await renderHook(() => useHomeChats(record, live, () => undefined))
  await act(async () => {
    await hook.result.current.load()
  })
  await waitFor(() => expect(hook.result.current.profiles).not.toBeNull())
  return hook
}

const faces = (r: ReturnType<typeof useHomeChats>) =>
  Object.fromEntries((r.profiles ?? []).map((p) => [p.name, [r.activity.get(p.name) ?? 'idle', r.waiting.get(p.name) ?? 0]]))

beforeEach(() => mockRecordNote.mockClear())

describe('useHomeChats agent faces (D7b)', () => {
  it('gives each face only its own live sessions', async () => {
    const { live } = fakeLive(ROWS)
    const { result } = await loaded(live)
    expect(faces(result.current)).toEqual({ linus: ['working', 0], nick: ['waiting', 1], meredith: ['idle', 0] })
    expect(result.current.working).toBe(1)
    expect(summaryLine(0, result.current.working ?? 0)).toContain('1 agent working')
    // Row badges stay keyed by session id.
    expect(result.current.status.get('s-nick')).toBe('waiting')
  })

  it('keeps per-profile faces under the agent filter, while the list shows only that agent', async () => {
    const { live } = fakeLive(ROWS)
    const { result } = await loaded(live)
    await act(async () => result.current.setFilter('meredith'))
    await act(async () => {
      await result.current.load()
    })
    expect(result.current.filter).toBe('meredith')
    expect(result.current.sessions?.map((s) => s.id)).toEqual(['s-meredith'])
    expect(faces(result.current)).toEqual({ linus: ['working', 0], nick: ['waiting', 1], meredith: ['idle', 0] })
    expect(result.current.working).toBe(1)
  })

  it('counts an unattributable live session for no face, and notes it once', async () => {
    const { live } = fakeLive([{ session_key: 's-elsewhere', id: 'live-9', status: 'waiting' }])
    const { result } = await loaded(live)
    expect(faces(result.current)).toEqual({ linus: ['idle', 0], nick: ['idle', 0], meredith: ['idle', 0] })
    expect(result.current.working).toBe(0)
    await act(async () => {
      await result.current.load()
    })
    expect(mockRecordNote).toHaveBeenCalledTimes(1)
    expect(mockRecordNote).toHaveBeenCalledWith('b1', 'unattributed_live', 1)
  })

  it('attributes a brand-new session by the chat this phone opened for it', async () => {
    const { live } = fakeLive([{ session_key: 's-new', id: 'live-3', status: 'working' }], [{ storedId: 's-new', profile: 'meredith' }])
    const { result } = await loaded(live)
    expect(faces(result.current)).toEqual({ linus: ['idle', 0], nick: ['idle', 0], meredith: ['working', 0] })
    expect(result.current.working).toBe(1)
  })

  it('reads session.active_list once per load', async () => {
    const { live, calls } = fakeLive(ROWS)
    const { result } = await loaded(live)
    const before = calls.filter((c) => c.method === 'session.active_list').length
    expect(before).toBe(1)
    await act(async () => {
      await result.current.load()
    })
    expect(calls.filter((c) => c.method === 'session.active_list').length).toBe(2)
  })
})
