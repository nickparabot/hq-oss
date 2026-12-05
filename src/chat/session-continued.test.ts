/**
 * @jest-environment node
 *
 * D8 AC-C12 (spec A.3 C-10) at the session seam, and AC-C17 (listSessions' request shape).
 * A prompt, a steer and a queued message that the gateway accepted each report the stored id once;
 * a failed or rejected send reports nothing.
 */
import { listSessions, SESSION_LIST_LIMIT } from './api'
import { ChatSession, type ChatTransport } from './session'
import type { ChatEvent } from './transcript'

type Handler = (params: Record<string, unknown>) => unknown

function transport(handlers: Record<string, Handler> = {}) {
  const any = new Set<(e: ChatEvent) => void>()
  const calls: [string, Record<string, unknown>][] = []
  const all: Record<string, Handler> = {
    'session.resume': () => ({ session_id: 'live-1', stored_session_id: 'w-1', messages: [] }),
    'prompt.submit': () => ({ status: 'ok' }),
    'session.steer': () => ({ status: 'queued' }),
    ...handlers
  }
  const t: ChatTransport & { calls: typeof calls; emit(e: ChatEvent): void; handlers: Record<string, Handler> } = {
    calls,
    handlers: all,
    async request<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
      calls.push([method, params])
      const h = all[method]
      if (!h) throw new Error(`unexpected ${method}`)
      return (await h(params)) as T
    },
    onAny(h) {
      any.add(h)
      return () => any.delete(h)
    },
    onReady: () => () => undefined,
    emit: (e) => any.forEach((h) => h(e))
  }
  return t
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r))
}

describe('ChatSession onUserSent (AC-C12)', () => {
  it('fires for an accepted prompt, steer and queued message, with the stored id', async () => {
    const t = transport()
    const sent = jest.fn()
    const s = new ChatSession(t, { profile: 'nick', storedId: 'w-1', onUserSent: sent })
    await s.open()
    expect(await s.send('hi')).toBe(true)
    expect(sent).toHaveBeenLastCalledWith('w-1')
    t.emit({ type: 'message.start', session_id: 'live-1', seq: 1 })
    expect(await s.steer('left')).toBe('queued')
    s.enqueue('later')
    t.emit({ type: 'message.complete', session_id: 'live-1', seq: 2, payload: { text: 'ok' } })
    await flush()
    expect(t.calls.filter((c) => c[0] === 'prompt.submit').at(-1)?.[1]).toMatchObject({ queued: true, text: 'later' })
    expect(sent).toHaveBeenCalledTimes(3)
  })

  it('does not fire when the send fails or the steer is rejected', async () => {
    const t = transport({ 'prompt.submit': () => Promise.reject(new Error('boom')), 'session.steer': () => ({ status: 'rejected' }) })
    const sent = jest.fn()
    const s = new ChatSession(t, { profile: 'nick', storedId: 'w-1', onUserSent: sent })
    await s.open()
    expect(await s.send('hi')).toBe(false)
    expect(sent).not.toHaveBeenCalled()
  })

  it('a callback that throws never breaks the send', async () => {
    const s = new ChatSession(transport(), {
      profile: 'nick',
      storedId: 'w-1',
      onUserSent: () => {
        throw new Error('storage gone')
      }
    })
    await s.open()
    await expect(s.send('hi')).resolves.toBe(true)
  })
})

describe('listSessions (AC-C17)', () => {
  it('asks for limit 200 and keeps source on each row; a missing source stays missing', async () => {
    const request = jest.fn(async () => ({
      sessions: [
        { id: 'a', title: 'A', source: 'webhook', started_at: 2 },
        { id: 'b', title: 'B', source: '', started_at: 3 },
        { id: 'c', title: 'C', started_at: 1 },
        { id: 'd', title: 'D', source: 7, started_at: 0 }
      ]
    }))
    const rows = await listSessions({ request } as never, 'nick')
    expect(SESSION_LIST_LIMIT).toBe(200)
    expect(request).toHaveBeenCalledWith('session.list', { limit: 200, profile: 'nick' })
    expect(rows.map((r) => [r.id, r.source, 'source' in r])).toEqual([
      ['b', '', true],
      ['a', 'webhook', true],
      ['c', undefined, false],
      ['d', '', true]
    ])
  })
})
