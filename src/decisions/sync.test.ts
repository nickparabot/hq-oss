/**
 * @jest-environment node
 */
import type { ServerRequest } from '../hermes/shared/src/json-rpc-channel'
import { RequestCenter } from '../chat/requests'
import { MAX_ACTIVATE, liveSessions, syncOpenRequests, type Rpc } from './sync'

function req(id: string, session = 's1', replayed = false) {
  const r = { id, method: 'approval', params: { session_id: session, command: 'ls' }, replayed, respond: jest.fn(), fail: jest.fn(), decline: jest.fn() }
  return r as typeof r & ServerRequest
}

function rpc(sessions: unknown[], onActivate: (sid: string) => void | Promise<void> = () => undefined): Rpc & { request: jest.Mock } {
  const request = jest.fn(async (method: string, params?: Record<string, unknown>): Promise<unknown> => {
    if (method === 'session.active_list') return { sessions }
    if (method === 'session.activate') {
      await onActivate(String(params?.session_id))
      return {}
    }
    throw new Error(`unexpected ${method}`)
  })
  return { request } as unknown as Rpc & { request: jest.Mock }
}

describe('liveSessions', () => {
  it('maps ids, falls back to the live id for storedId, drops junk', async () => {
    const r = rpc([{ id: 'a', session_key: 'k', title: 'T', status: 'waiting' }, { id: 'b' }, null, { title: 'no id' }, 'x'])
    expect(await liveSessions(r)).toEqual([
      { id: 'a', storedId: 'k', title: 'T', status: 'waiting' },
      { id: 'b', storedId: 'b', title: '', status: '' }
    ])
  })

  it('a non-object answer is no sessions', async () => {
    const r: Rpc = { request: async <T>() => null as T }
    expect(await liveSessions(r)).toEqual([])
  })
})

describe('syncOpenRequests (reconnect + cold start replay)', () => {
  it('activates only waiting sessions, omit_messages; replayed cards reopen, the rest end elsewhere', async () => {
    const center = new RequestCenter({ deliver: async () => 'ok', now: () => 1 })
    center.handle(req('keep'))
    center.handle(req('gone'))
    center.clear()
    expect(center.all().map((r) => r.state)).toEqual(['stale', 'stale'])
    const r = rpc(
      [
        { id: 's1', status: 'waiting' },
        { id: 's2', status: 'idle' }
      ],
      (sid) => {
        // The vendored channel re-delivers open_requests before activate resolves.
        if (sid === 's1') center.handle(req('keep', 's1', true))
      }
    )
    const sessions = await syncOpenRequests(r, center)
    expect(sessions.map((s) => s.id)).toEqual(['s1', 's2'])
    expect(r.request).toHaveBeenCalledWith('session.activate', { session_id: 's1', omit_messages: true }, 20_000)
    expect(r.request.mock.calls.filter((c) => c[0] === 'session.activate')).toHaveLength(1)
    expect(center.get('keep')).toMatchObject({ state: 'open', replayed: true })
    expect(center.get('gone')).toMatchObject({ state: 'superseded', ended: { reason: 'elsewhere' } })
  })

  it('a failed activate presumes nothing ended: stale cards stay stale', async () => {
    const center = new RequestCenter({ deliver: async () => 'ok', now: () => 1 })
    center.handle(req('a'))
    center.clear()
    const r = rpc([{ id: 's1', status: 'waiting' }], () => Promise.reject(new Error('timeout')))
    await syncOpenRequests(r, center)
    expect(center.get('a')?.state).toBe('stale')
  })

  it('caps the number of activations', async () => {
    const sessions = Array.from({ length: MAX_ACTIVATE + 5 }, (_, i) => ({ id: `s${i}`, status: 'waiting' }))
    const r = rpc(sessions)
    const resynced = jest.fn()
    await syncOpenRequests(r, { resynced })
    expect(r.request.mock.calls.filter((c) => c[0] === 'session.activate')).toHaveLength(MAX_ACTIVATE)
    expect(resynced).toHaveBeenCalledTimes(1)
  })
})
