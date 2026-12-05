/**
 * @jest-environment node
 */
import type { AssistantItem, ChatEvent, NoticeItem, UserItem } from './transcript'
import { ChatSession, errorText, type ChatTransport } from './session'

type Handler = (params: Record<string, unknown>) => unknown

function transport(handlers: Record<string, Handler> = {}) {
  const any = new Set<(e: ChatEvent) => void>()
  const ready = new Set<() => void>()
  const resumed = new Set<() => void>()
  const calls: [string, Record<string, unknown>][] = []
  const t: ChatTransport & {
    calls: [string, Record<string, unknown>][]
    handlers: Record<string, Handler>
    emit(e: ChatEvent): void
    ready(): void
    resumed(): void
    barrier: Promise<boolean> | undefined
    listenerCount(): number
  } = {
    calls,
    handlers: {
      'session.create': () => ({ session_id: 'live-1', stored_session_id: 'stored-1', info: { model: 'opus' } }),
      'prompt.submit': () => ({ status: 'ok' }),
      ...handlers
    },
    barrier: undefined,
    async request<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
      calls.push([method, params])
      const h = t.handlers[method]
      if (!h) throw new Error(`unexpected ${method}`)
      return (await h(params)) as T
    },
    onAny(h) {
      any.add(h)
      return () => any.delete(h)
    },
    onReady(h) {
      ready.add(h)
      return () => ready.delete(h)
    },
    onResumed(h) {
      resumed.add(h)
      return () => resumed.delete(h)
    },
    sessionReplayBarrier: () => t.barrier,
    emit: (e) => any.forEach((h) => h(e)),
    ready: () => ready.forEach((h) => h()),
    resumed: () => resumed.forEach((h) => h()),
    listenerCount: () => any.size + ready.size + resumed.size
  }
  return t
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r))
}
const methods = (t: ReturnType<typeof transport>) => t.calls.map((c) => c[0])

describe('ChatSession: new chat', () => {
  it('creates the session on first send with the profile, then submits (AC-15)', async () => {
    const t = transport()
    const created = jest.fn()
    const s = new ChatSession(t, { profile: 'work', onCreated: created })
    expect(s.current).toMatchObject({ storedId: null, liveId: null, loading: false })
    await expect(s.send('  hello  ')).resolves.toBe(true)
    expect(t.calls).toEqual([
      ['session.create', { profile: 'work', source: 'hq' }],
      ['prompt.submit', { profile: 'work', session_id: 'live-1', text: 'hello' }]
    ])
    expect(created).toHaveBeenCalledWith('stored-1')
    expect(s.current).toMatchObject({ storedId: 'stored-1', liveId: 'live-1' })
    expect(s.current.transcript.model).toBe('opus')
    expect(s.current.transcript.items[0]).toMatchObject({ kind: 'user', text: 'hello', sending: false })
  })

  it('omits profile when none is chosen and ignores blank sends', async () => {
    const t = transport()
    const s = new ChatSession(t, { profile: '' })
    await expect(s.send('   ')).resolves.toBe(false)
    expect(t.calls).toEqual([])
    await s.send('x')
    expect(t.calls[0]).toEqual(['session.create', { source: 'hq' }])
  })

  it('creates only once under concurrent sends', async () => {
    const t = transport()
    const s = new ChatSession(t, { profile: 'p' })
    await Promise.all([s.send('a'), s.send('b')])
    expect(methods(t).filter((m) => m === 'session.create')).toHaveLength(1)
  })

  it('shows "Not sent" when submit fails, and the busy toast when the gateway queues it', async () => {
    const t = transport({
      'prompt.submit': () => {
        throw new Error('socket closed')
      }
    })
    const s = new ChatSession(t, { profile: 'p' })
    await expect(s.send('x')).resolves.toBe(false)
    expect((s.current.transcript.items[1] as NoticeItem).text).toBe('Not sent: socket closed')

    t.handlers['prompt.submit'] = () => ({ status: 'queued' })
    await s.send('y')
    expect(s.current.toast).toBe('The agent was busy. Your message runs next.')
    s.clearToast()
    expect(s.current.toast).toBe('')
  })
})

describe('ChatSession: streaming and events', () => {
  it('applies only events for its live session and notifies subscribers', async () => {
    const t = transport()
    const s = new ChatSession(t, { profile: 'p' })
    const fn = jest.fn()
    const off = s.subscribe(fn)
    await s.send('q')
    fn.mockClear()
    t.emit({ type: 'message.delta', session_id: 'other', payload: { text: 'nope' } })
    expect(fn).not.toHaveBeenCalled()
    t.emit({ type: 'message.delta', session_id: 'live-1', seq: 1, payload: { text: 'yes' } })
    expect(fn).toHaveBeenCalled()
    expect((s.current.transcript.items[1] as AssistantItem).text).toBe('yes')
    off()
  })

  it('ignores events before a live id exists', () => {
    const t = transport()
    const s = new ChatSession(t, { profile: 'p' })
    t.emit({ type: 'message.delta', session_id: 'live-1', payload: { text: 'x' } })
    expect(s.current.transcript.items).toEqual([])
  })
})

describe('ChatSession: steer / interrupt (AC-17)', () => {
  async function running(handlers: Record<string, Handler> = {}) {
    const t = transport(handlers)
    const s = new ChatSession(t, { profile: 'p' })
    await s.send('go')
    t.emit({ type: 'message.start', session_id: 'live-1', seq: 1 })
    return { t, s }
  }

  it('steers the running turn via session.steer and tags the bubble', async () => {
    const { t, s } = await running({ 'session.steer': () => ({ status: 'queued' }) })
    await expect(s.steer('  turn left ')).resolves.toBe('queued')
    expect(t.calls.at(-1)).toEqual(['session.steer', { profile: 'p', session_id: 'live-1', text: 'turn left' }])
    expect(s.current.transcript.items.find((i) => i.kind === 'user' && (i as UserItem).steer)).toMatchObject({ text: 'turn left' })
    expect(s.current.toast).toBe('Steer queued for next checkpoint')
  })

  it('reports redirected as steered, and rejection / errors without a bubble', async () => {
    const { t, s } = await running({ 'session.steer': () => ({ status: 'redirected' }) })
    await expect(s.steer('a')).resolves.toBe('steered')
    t.handlers['session.steer'] = () => ({ status: 'rejected' })
    const before = s.current.transcript.items.length
    await expect(s.steer('b')).resolves.toBe('rejected')
    expect(s.current.transcript.items).toHaveLength(before)
    expect(s.current.toast).toMatch(/Queue it instead/)
    t.handlers['session.steer'] = () => {
      throw new Error('gone')
    }
    await expect(s.steer('c')).resolves.toBe('rejected')
    expect(s.current.toast).toBe('Steer failed: gone')
  })

  it('cannot steer without a live session', async () => {
    const t = transport()
    const s = new ChatSession(t, { profile: 'p' })
    await expect(s.steer('x')).resolves.toBe('rejected')
    expect(t.calls).toEqual([])
  })

  it('interrupt calls session.interrupt; the turn ends Stopped from message.complete', async () => {
    const { t, s } = await running({ 'session.interrupt': () => ({}) })
    await s.interrupt()
    expect(t.calls.at(-1)).toEqual(['session.interrupt', { profile: 'p', session_id: 'live-1' }])
    t.emit({ type: 'message.complete', session_id: 'live-1', seq: 2, payload: { status: 'interrupted' } })
    expect(s.current.transcript.running).toBe(false)
    expect(s.current.transcript.items.at(-1)).toMatchObject({ kind: 'assistant', end: 'interrupted' })
  })

  it('interrupt failure becomes a toast', async () => {
    const { s } = await running({
      'session.interrupt': () => {
        throw new Error('nope')
      }
    })
    await s.interrupt()
    expect(s.current.toast).toBe('Stop failed: nope')
  })
})

describe('ChatSession: queue (AC-18)', () => {
  it('holds queued messages while running and drains one per finished turn with queued:true', async () => {
    const t = transport()
    const s = new ChatSession(t, { profile: 'p' })
    await s.send('first')
    t.emit({ type: 'message.start', session_id: 'live-1', seq: 1 })
    s.enqueue('second')
    s.enqueue('third')
    s.enqueue('   ')
    expect(s.current.queue.map((q) => q.text)).toEqual(['second', 'third'])
    expect(methods(t).filter((m) => m === 'prompt.submit')).toHaveLength(1)

    t.emit({ type: 'message.complete', session_id: 'live-1', seq: 2, payload: { text: 'done' } })
    await flush()
    expect(t.calls.at(-1)).toEqual(['prompt.submit', { profile: 'p', session_id: 'live-1', text: 'second', queued: true }])
    expect(s.current.queue.map((q) => q.text)).toEqual(['third'])
    expect(s.current.transcript.running).toBe(true)

    t.emit({ type: 'message.complete', session_id: 'live-1', seq: 3, payload: { text: 'done 2' } })
    await flush()
    expect(t.calls.at(-1)?.[1]).toMatchObject({ text: 'third', queued: true })
    expect(s.current.queue).toEqual([])
  })

  it('sends immediately when idle, and removeQueued drops an entry', async () => {
    const t = transport()
    const s = new ChatSession(t, { profile: 'p' })
    await s.send('a')
    t.emit({ type: 'message.start', session_id: 'live-1', seq: 1 })
    s.enqueue('keep')
    s.enqueue('drop')
    s.removeQueued(s.current.queue[1].id)
    expect(s.current.queue.map((q) => q.text)).toEqual(['keep'])

    const idle = new ChatSession(transport(), { profile: 'p' })
    idle.enqueue('now')
    await flush()
    expect(idle.current.queue).toEqual([])
    expect(idle.current.liveId).toBe('live-1')
  })

  it('puts the head back when the queued submit fails', async () => {
    const t = transport()
    const s = new ChatSession(t, { profile: 'p' })
    await s.send('a')
    t.emit({ type: 'message.start', session_id: 'live-1', seq: 1 })
    s.enqueue('retry me')
    t.handlers['prompt.submit'] = () => {
      throw new Error('offline')
    }
    t.emit({ type: 'message.complete', session_id: 'live-1', seq: 2, payload: {} })
    await flush()
    expect(s.current.queue.map((q) => q.text)).toEqual(['retry me'])
    expect(s.current.transcript.items.some((i) => i.kind === 'notice' && i.text === 'Not sent: offline')).toBe(true)
  })
})

describe('ChatSession: resume and reconnect recovery (AC-20, AC-58)', () => {
  const snapshot = {
    session_id: 'live-9',
    stored_session_id: 'stored-9',
    messages: [
      { role: 'user', text: 'old q', row_id: 1 },
      { role: 'assistant', text: 'old a', row_id: 2 }
    ],
    info: { title: 'Old chat' }
  }

  it('opens a stored session with inline_images=false and paints the snapshot', async () => {
    const t = transport({ 'session.resume': () => snapshot })
    const s = new ChatSession(t, { profile: 'p', storedId: 'stored-9' })
    expect(s.current.loading).toBe(true)
    await s.open()
    expect(t.calls[0]).toEqual(['session.resume', { profile: 'p', session_id: 'stored-9', inline_images: false }])
    expect(s.current).toMatchObject({ liveId: 'live-9', storedId: 'stored-9', loading: false, loadError: '' })
    expect(s.current.transcript.title).toBe('Old chat')
    expect(s.current.transcript.items).toHaveLength(2)
  })

  it('surfaces a resume failure for Retry', async () => {
    const t = transport({
      'session.resume': () => {
        throw new Error('session not found')
      }
    })
    const s = new ChatSession(t, { profile: 'p', storedId: 'x' })
    await s.open()
    expect(s.current).toMatchObject({ loading: false, loadError: 'session not found' })
  })

  it('open() on a new chat does nothing', async () => {
    const t = transport()
    await new ChatSession(t, { profile: 'p' }).open()
    expect(t.calls).toEqual([])
  })

  const WATERMARK = Number.MAX_SAFE_INTEGER
  const live = (extra: Record<string, Handler> = {}) => {
    const since = extra['session.events.since'] ?? (() => ({ events: [], truncated: false }))
    return transport({
      'session.resume': () => snapshot,
      'session.activate': () => ({ session_id: 'live-9' }),
      ...extra,
      // The snapshot watermark read (right after every resume) answers the ring position.
      'session.events.since': (params) => (params.last_seen === WATERMARK ? { events: [], latest_seq: 0, truncated: false } : since(params))
    })
  }
  const resumes = (t: ReturnType<typeof transport>) => methods(t).filter((m) => m === 'session.resume').length

  it('on reconnect: waits for the replay, rebinds with session.activate, then catches up from the last seq (AC-58)', async () => {
    const t = live({
      'session.events.since': () => ({
        events: [
          { type: 'message.delta', session_id: 'live-9', seq: 3, payload: { text: 'dup' } },
          { type: 'message.delta', session_id: 'live-9', seq: 4, payload: { text: ' more' } }
        ],
        truncated: false
      })
    })
    const s = new ChatSession(t, { profile: 'p', storedId: 'stored-9' })
    await s.open()
    t.emit({ type: 'message.start', session_id: 'live-9', seq: 2 })
    t.emit({ type: 'message.delta', session_id: 'live-9', seq: 3, payload: { text: 'x' } })
    let release!: (ok: boolean) => void
    t.barrier = new Promise((r) => (release = r))
    t.ready()
    await flush()
    expect(methods(t)).not.toContain('session.activate')
    release(true)
    await flush()
    expect(t.calls.slice(-2)).toEqual([
      ['session.activate', { profile: 'p', session_id: 'live-9', omit_messages: true }],
      ['session.events.since', { session_id: 'live-9', last_seen: 3 }]
    ])
    // seq 3 was a duplicate and is dropped; seq 4 applies.
    expect((s.current.transcript.items.at(-1) as AssistantItem).text).toBe('x more')
    expect(resumes(t)).toBe(1)
  })

  // A3.2: the transcript gets what happened while HQ was away, on both return paths.
  it('back after a suspend (new socket): the reply finished while away is in the transcript', async () => {
    const t = live({
      'session.events.since': () => ({
        events: [
          { type: 'message.delta', session_id: 'live-9', seq: 3, payload: { text: ' while away' } },
          { type: 'message.complete', session_id: 'live-9', seq: 4, payload: { text: 'started while away' } }
        ],
        truncated: false
      })
    })
    const s = new ChatSession(t, { profile: 'p', storedId: 'stored-9' })
    await s.open()
    t.emit({ type: 'message.start', session_id: 'live-9', seq: 1 })
    t.emit({ type: 'message.delta', session_id: 'live-9', seq: 2, payload: { text: 'started' } })
    // suspend → resume → new socket → gateway.ready
    t.ready()
    await flush()
    const last = s.current.transcript.items.at(-1) as AssistantItem
    expect(last.text).toBe('started while away')
    expect(s.current.transcript.running).toBe(false)
  })

  it('back inside the grace (same socket, probe ok): catches up from the last seq, no activate', async () => {
    const t = live({
      'session.events.since': () => ({
        events: [
          { type: 'message.delta', session_id: 'live-9', seq: 2, payload: { text: 'dup' } },
          { type: 'message.delta', session_id: 'live-9', seq: 3, payload: { text: ' missed' } }
        ],
        truncated: false
      })
    })
    const s = new ChatSession(t, { profile: 'p', storedId: 'stored-9' })
    await s.open()
    t.emit({ type: 'message.start', session_id: 'live-9', seq: 1 })
    t.emit({ type: 'message.delta', session_id: 'live-9', seq: 2, payload: { text: 'seen' } })
    t.resumed()
    await flush()
    expect(methods(t)).not.toContain('session.activate')
    expect(t.calls.at(-1)).toEqual(['session.events.since', { session_id: 'live-9', last_seen: 2 }])
    expect((s.current.transcript.items.at(-1) as AssistantItem).text).toBe('seen missed')
  })

  it('back inside the grace with a truncated window: re-resumes from the stored transcript', async () => {
    const t = live({ 'session.events.since': () => ({ events: [], truncated: true }) })
    const s = new ChatSession(t, { profile: 'p', storedId: 'stored-9' })
    await s.open()
    t.resumed()
    await flush()
    expect(resumes(t)).toBe(2)
  })

  // A3.2 dogfood: an idle chat opened from a snapshot showed every message twice after HQ came back.
  it('an idle chat opened from a snapshot does not replay the ring on top of it after a reconnect', async () => {
    const ring = [
      { type: 'message.start', session_id: 'live-9', seq: 1 },
      { type: 'message.delta', session_id: 'live-9', seq: 2, payload: { text: 'old a' } },
      { type: 'message.complete', session_id: 'live-9', seq: 3, payload: { text: 'old a' } }
    ]
    const t = transport({
      'session.resume': () => snapshot,
      'session.activate': () => ({ session_id: 'live-9' }),
      'session.events.since': (p) => ({ events: ring.filter((e) => e.seq > Number(p.last_seen)), latest_seq: 3, truncated: false })
    })
    const s = new ChatSession(t, { profile: 'p', storedId: 'stored-9' })
    await s.open()
    expect(s.current.transcript.items).toHaveLength(2)
    t.ready() // back from the background on a new socket
    await flush()
    t.resumed() // and the same-socket path
    await flush()
    expect(t.calls.filter((c) => c[0] === 'session.events.since').map((c) => c[1].last_seen)).toEqual([Number.MAX_SAFE_INTEGER, 3, 3])
    expect(s.current.transcript.items).toHaveLength(2)
    expect(resumes(t)).toBe(1)
  })

  it('without a watermark (older gateway), recovery re-resumes instead of replaying from seq 0', async () => {
    const t = transport({
      'session.resume': () => snapshot,
      'session.activate': () => ({ session_id: 'live-9' }),
      'session.events.since': () => ({ events: [{ type: 'message.delta', session_id: 'live-9', seq: 1, payload: { text: 'dup' } }], truncated: false })
    })
    const s = new ChatSession(t, { profile: 'p', storedId: 'stored-9' })
    await s.open()
    t.ready()
    await flush()
    expect(resumes(t)).toBe(2)
    expect(s.current.transcript.items).toHaveLength(2)
  })

  it('drops duplicate seq frames from overlapping replays', async () => {
    const t = live()
    const s = new ChatSession(t, { profile: 'p', storedId: 'stored-9' })
    await s.open()
    t.emit({ type: 'message.start', session_id: 'live-9', seq: 1 })
    t.emit({ type: 'message.delta', session_id: 'live-9', seq: 2, payload: { text: 'a' } })
    t.emit({ type: 'message.delta', session_id: 'live-9', seq: 2, payload: { text: 'a' } })
    t.emit({ type: 'message.delta', session_id: 'live-9', seq: 3, payload: { text: 'b' } })
    expect((s.current.transcript.items.at(-1) as AssistantItem).text).toBe('ab')
  })

  it('re-resumes when the catch-up window was truncated', async () => {
    const t = live({ 'session.events.since': () => ({ events: [], truncated: true }) })
    const s = new ChatSession(t, { profile: 'p', storedId: 'stored-9' })
    await s.open()
    t.ready()
    await flush()
    expect(resumes(t)).toBe(2)
  })

  it('re-resumes when the session is no longer live (activate refused: reaped or backend restarted)', async () => {
    const t = live({
      'session.activate': () => {
        throw new Error('session no longer live; retry resume')
      }
    })
    const s = new ChatSession(t, { profile: 'p', storedId: 'stored-9' })
    await s.open()
    t.ready()
    await flush()
    expect(resumes(t)).toBe(2)
    // Only the snapshot watermark reads (one per resume), never a catch-up from a seq.
    expect(t.calls.filter((c) => c[0] === 'session.events.since').every((c) => c[1].last_seen === WATERMARK)).toBe(true)
  })

  it('waits for the next ready when the barrier reports the socket lost again', async () => {
    const t = live()
    const s = new ChatSession(t, { profile: 'p', storedId: 'stored-9' })
    await s.open()
    t.barrier = Promise.resolve(false)
    t.ready()
    await flush()
    expect(methods(t)).toEqual(['session.resume', 'session.events.since']) // the snapshot watermark only
  })

  it('adds a notice when the recovery resume fails', async () => {
    let n = 0
    const t = live({
      'session.resume': () => {
        n += 1
        if (n > 1) throw new Error('restarting')
        return snapshot
      },
      'session.activate': () => {
        throw new Error('session no longer live; retry resume')
      }
    })
    const s = new ChatSession(t, { profile: 'p', storedId: 'stored-9' })
    await s.open()
    t.ready()
    await flush()
    expect(s.current.transcript.items.at(-1)).toMatchObject({ kind: 'notice', tone: 'error', text: "Couldn't refresh this chat: restarting" })
  })

  it('does nothing on ready before it has a live session, or after dispose', async () => {
    const t = transport({ 'session.resume': () => snapshot })
    const s = new ChatSession(t, { profile: 'p' })
    t.ready()
    await flush()
    expect(t.calls).toEqual([])
    s.dispose()
    expect(t.listenerCount()).toBe(0)
  })
})

describe('ChatSession: session actions (AC-20, AC-20a)', () => {
  async function live(handlers: Record<string, Handler>) {
    const t = transport(handlers)
    const s = new ChatSession(t, { profile: 'p' })
    await s.send('hi')
    return { t, s }
  }

  it('rename sets the title, and explains a title conflict', async () => {
    const { t, s } = await live({ 'session.title': (p) => ({ title: p.title }) })
    await expect(s.rename('  New  ')).resolves.toEqual({ ok: true })
    expect(s.current.transcript.title).toBe('New')
    t.handlers['session.title'] = () => {
      throw new Error('UNIQUE constraint failed: sessions.title')
    }
    await expect(s.rename('Dup')).resolves.toEqual({ ok: false, message: 'A session with this title already exists' })
    await expect(s.rename('  ')).resolves.toEqual({ ok: false, message: 'Type a title.' })
  })

  it('branch names it "<title> (branch)" and returns the stored id', async () => {
    const { t, s } = await live({ 'session.branch': () => ({ session_id: 'live-2', stored_session_id: 'stored-2' }), 'session.title': () => ({}) })
    await s.rename('Plan')
    await expect(s.branch()).resolves.toBe('stored-2')
    expect(t.calls.at(-1)).toEqual(['session.branch', { profile: 'p', session_id: 'live-1', name: 'Plan (branch)' }])
  })

  it('archive uses the stored id', async () => {
    const { t, s } = await live({ 'session.archive': () => ({}) })
    await s.setArchived(true)
    expect(t.calls.at(-1)).toEqual(['session.archive', { profile: 'p', session_id: 'stored-1', archived: true }])
  })

  it('model switch is per chat (--session) and asks before an expensive model', async () => {
    const { t, s } = await live({ 'config.set': () => ({ confirm_required: true, confirm_message: 'This model is expensive.' }) })
    await expect(s.setModel('anthropic', 'opus-big')).resolves.toEqual({ confirm: 'This model is expensive.' })
    expect(t.calls.at(-1)?.[1]).toEqual({ profile: 'p', session_id: 'live-1', key: 'model', value: 'opus-big --provider anthropic --session' })
    t.handlers['config.set'] = () => ({ info: { model: 'opus-big' }, warning: 'slow', deferred: true })
    await expect(s.setModel('anthropic', 'opus-big', true)).resolves.toEqual({ warning: 'slow', deferred: true })
    expect(t.calls.at(-1)?.[1]).toMatchObject({ confirm_expensive_model: true })
    expect(s.current.transcript.model).toBe('opus-big')
  })

  it('stops a subagent and adds local notices', async () => {
    const { t, s } = await live({ 'subagent.interrupt': () => ({ found: true }) })
    await expect(s.stopSubagent('sa1')).resolves.toBe(true)
    expect(t.calls.at(-1)).toEqual(['subagent.interrupt', { profile: 'p', session_id: 'live-1', subagent_id: 'sa1' }])
    s.notice('slash output')
    expect(s.current.transcript.items.at(-1)).toMatchObject({ kind: 'notice', text: 'slash output', tone: 'info' })
    await expect(s.liveSession()).resolves.toBe('live-1')
  })
})

describe('errorText', () => {
  it('reads errors and strings, never leaks objects', () => {
    expect(errorText(new Error('x'))).toBe('x')
    expect(errorText('y')).toBe('y')
    expect(errorText({ token: 'secret' })).toBe('Something went wrong.')
  })
})

describe('ChatSession: autonomy (R-A3-1)', () => {
  it('tracks session.info yolo / approval_mode, from create, events and resume', async () => {
    const t = transport({ 'session.create': () => ({ session_id: 'live-1', stored_session_id: 'stored-1', info: { model: 'opus', yolo: false, approval_mode: 'manual' } }) })
    const s = new ChatSession(t, { profile: 'work' })
    await s.send('hi')
    expect(s.current.transcript.autonomy).toEqual({ yolo: false, approvalMode: 'manual' })
    t.emit({ type: 'session.info', session_id: 'live-1', payload: { yolo: true, approval_mode: 'off' } })
    expect(s.current.transcript.autonomy).toEqual({ yolo: true, approvalMode: 'off' })
    // A session.info without the fields keeps what we know.
    t.emit({ type: 'session.info', session_id: 'live-1', payload: { model: 'x' } })
    expect(s.current.transcript.autonomy).toEqual({ yolo: true, approvalMode: 'off' })
  })

  it('applyAutonomy folds slash results into the banner state', async () => {
    const s = new ChatSession(transport(), { profile: '' })
    s.applyAutonomy({ sessionYolo: true })
    expect(s.current.transcript.autonomy.yolo).toBe(true)
    s.applyAutonomy({ sessionYolo: false })
    expect(s.current.transcript.autonomy.yolo).toBe(false)
    s.applyAutonomy({ approvalMode: 'off' })
    expect(s.current.transcript.autonomy).toEqual({ yolo: true, approvalMode: 'off' })
    s.applyAutonomy({ approvalMode: 'manual' })
    expect(s.current.transcript.autonomy).toEqual({ yolo: false, approvalMode: 'manual' })
  })

  it('Turn off sends approvals manual + yolo off, with no biometric step, and clears the banner', async () => {
    const t = transport({
      'session.create': () => ({ session_id: 'live-1', stored_session_id: 'stored-1', info: { yolo: true, approval_mode: 'off' } }),
      'slash.exec': () => ({ output: 'Approval mode: manual (persistent profile setting).' }),
      'config.set': () => ({ key: 'yolo', value: '0' })
    })
    const s = new ChatSession(t, { profile: 'work' })
    await s.send('hi')
    t.calls.length = 0
    await expect(s.autonomyOff()).resolves.toBe(true)
    expect(t.calls).toEqual([
      ['slash.exec', { profile: 'work', session_id: 'live-1', command: 'approvals manual' }],
      ['config.set', { profile: 'work', session_id: 'live-1', key: 'yolo', value: 'off' }]
    ])
    expect(s.current.transcript.autonomy).toEqual({ yolo: false, approvalMode: 'manual' })
  })

  it('Turn off with only the session flag on sends just yolo off; a failure keeps the banner and says so', async () => {
    const t = transport({
      'session.create': () => ({ session_id: 'live-1', info: { yolo: true, approval_mode: 'manual' } }),
      'config.set': () => {
        throw new Error('stale session')
      }
    })
    const s = new ChatSession(t, { profile: '' })
    await s.send('hi')
    t.calls.length = 0
    await expect(s.autonomyOff()).resolves.toBe(false)
    expect(methods(t)).toEqual(['config.set'])
    expect(s.current.transcript.autonomy.yolo).toBe(true)
    expect(s.current.toast).toMatch(/Couldn't turn autonomy off/)
  })
})
