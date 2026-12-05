/**
 * @jest-environment node
 *
 * BackendConnection over the REAL vendored gateway client (src/hermes) with a scripted socket,
 * so the frame cap (AC-68), revoke (4403 / 401), reconnect and suspend paths run the same code
 * the phone runs.
 */
import { createGatewayClient } from '../hermes'
import { BackendConnection, capSocket, CLOSE_REVOKED, CLOSE_TOO_BIG, type CloseInfo, type LinkStatus, type RawSocket } from './connection'

type Listener = (ev: never) => void

class FakeSocket implements RawSocket {
  readyState = 0
  protocol?: string
  sent: string[] = []
  closedWith: { code?: number; reason?: string } | null = null
  private readonly listeners = new Map<string, Set<{ fn: Listener; once: boolean }>>()

  constructor(
    readonly url: string,
    readonly protocols: string[]
  ) {}

  send(data: string): void {
    this.sent.push(data)
  }

  close(code?: number, reason?: string): void {
    if (this.readyState === 3) return
    this.closedWith = { code, reason }
    this.readyState = 3
    this.emit('close', { code: code ?? 1000, reason: reason ?? '' })
  }

  addEventListener(type: string, fn: Listener, options?: unknown): void {
    const once = !!(options && typeof options === 'object' && (options as { once?: boolean }).once)
    if (!this.listeners.has(type)) this.listeners.set(type, new Set())
    this.listeners.get(type)!.add({ fn, once })
  }

  removeEventListener(type: string, fn: Listener): void {
    for (const l of this.listeners.get(type) ?? []) if (l.fn === fn) this.listeners.get(type)!.delete(l)
  }

  emit(type: string, ev: unknown): void {
    for (const l of [...(this.listeners.get(type) ?? [])]) {
      if (l.once) this.listeners.get(type)!.delete(l)
      ;(l.fn as (e: unknown) => void)(ev)
    }
  }

  // Server side.
  open(): void {
    this.readyState = 1
    this.emit('open', {})
  }
  frame(data: unknown): void {
    this.emit('message', { data })
  }
  event(type: string, payload: unknown = {}): void {
    this.frame(JSON.stringify({ jsonrpc: '2.0', method: 'event', params: { type, payload } }))
  }
  serverClose(code: number): void {
    this.readyState = 3
    this.emit('close', { code, reason: '' })
  }
}

const flush = () => new Promise((r) => setImmediate(r))

function harness(opts: { ticket?: () => Promise<string>; maxFrameBytes?: number } = {}) {
  const sockets: FakeSocket[] = []
  const timers: { fn: () => void; ms: number; cleared: boolean }[] = []
  const statuses: LinkStatus[] = []
  const ticket = jest.fn(opts.ticket ?? (async () => 'tkt'))
  const closes: CloseInfo[] = []
  const clock = { now: 1000 }
  const conn = new BackendConnection({
    client: { wsTicket: ticket, wsUrl: () => 'wss://hq.example.com/api/ws' },
    createSocket: (url, protocols) => {
      const s = new FakeSocket(url, protocols)
      sockets.push(s)
      return s
    },
    // No heartbeat / connect timers in unit tests; reconnect timers are captured below.
    createGateway: (o) => createGatewayClient({ ...o, heartbeatIntervalMs: 0, connectTimeoutMs: 0, requestTimeoutMs: 1000 }),
    wsProtocols: (t) => ['hermes.v1', `ticket.${t}`],
    maxFrameBytes: opts.maxFrameBytes,
    nowMs: () => clock.now,
    onClosed: (info) => closes.push(info),
    backoffMs: (attempt) => 100 * (attempt + 1),
    setTimer: (fn, ms) => {
      const t = { fn, ms, cleared: false }
      timers.push(t)
      return t
    },
    clearTimer: (h) => {
      ;(h as { cleared: boolean }).cleared = true
    }
  })
  conn.onStatus((s) => statuses.push(s))
  const fire = (ms: number) => {
    const t = timers.find((x) => !x.cleared && x.ms === ms)
    if (!t) throw new Error(`no live timer for ${ms} ms (have ${timers.filter((x) => !x.cleared).map((x) => x.ms)})`)
    t.cleared = true
    t.fn()
  }
  return { conn, sockets, timers, statuses, ticket, fire, closes, clock, last: () => sockets[sockets.length - 1] }
}

async function connectOpen(h: ReturnType<typeof harness>) {
  h.conn.start()
  await flush()
  h.last().open()
  await flush()
  h.last().event('gateway.ready')
  await flush()
}

describe('capSocket (AC-68)', () => {
  it('passes small frames, drops an oversized one, closes 1009 and stays tripped', () => {
    const raw = new FakeSocket('u', [])
    const over = jest.fn()
    const capped = capSocket(raw, 10, over)
    const seen: unknown[] = []
    const listener = (ev: never) => seen.push((ev as { data: unknown }).data)
    capped.addEventListener('message', listener)
    raw.frame('small')
    raw.frame(new Uint8Array(4))
    raw.frame('x'.repeat(11))
    raw.frame('after')
    expect(seen).toEqual(['small', new Uint8Array(4)])
    expect(over).toHaveBeenCalledWith(11)
    expect(raw.closedWith).toEqual({ code: CLOSE_TOO_BIG, reason: 'frame too large' })
    capped.removeEventListener('message', listener)
  })

  it('removes the wrapped listener, and passes other event types straight through', () => {
    const raw = new FakeSocket('u', [])
    const capped = capSocket(raw, 10, () => undefined)
    const fn = jest.fn()
    capped.addEventListener('message', fn)
    capped.removeEventListener('message', fn)
    raw.frame('hi')
    expect(fn).not.toHaveBeenCalled()
    const onOpen = jest.fn()
    capped.addEventListener('open', onOpen)
    raw.open()
    expect(onOpen).toHaveBeenCalled()
    expect(capped.readyState).toBe(1)
  })
})

describe('BackendConnection', () => {
  it('mints a ticket, dials with it as a subprotocol and goes open on gateway.ready', async () => {
    const h = harness()
    const ready = jest.fn()
    h.conn.onReady(ready)
    await connectOpen(h)
    expect(h.ticket).toHaveBeenCalledTimes(1)
    expect(h.sockets).toHaveLength(1)
    expect(h.last().url).toBe('wss://hq.example.com/api/ws')
    expect(h.last().protocols).toEqual(['hermes.v1', 'ticket.tkt'])
    expect(h.last().url).not.toContain('tkt')
    expect(h.conn.isOpen).toBe(true)
    expect(ready).toHaveBeenCalledTimes(1)
    expect(h.statuses.map((s) => s.state)).toEqual(['idle', 'connecting', 'open'])
    // start() while open is a no-op
    h.conn.start()
    await flush()
    expect(h.sockets).toHaveLength(1)
    h.conn.dispose()
  })

  it('an oversized frame closes only this connection and reconnects with a clear reason (AC-68)', async () => {
    const h = harness({ maxFrameBytes: 256 })
    await connectOpen(h)
    h.last().frame('x'.repeat(257))
    await flush()
    expect(h.sockets[0].closedWith?.code).toBe(CLOSE_TOO_BIG)
    const s = h.conn.current
    expect(s.state).toBe('reconnecting')
    expect(s.detail).toMatch(/larger than this phone accepts/)
    h.fire(100)
    await flush()
    expect(h.sockets).toHaveLength(2)
    h.last().open()
    await flush()
    h.last().event('gateway.ready')
    expect(h.conn.isOpen).toBe(true)
    expect(h.conn.current.attempt).toBe(0)
    h.conn.dispose()
  })

  it('retries with backoff on a lost connection and fires onReady again', async () => {
    const h = harness()
    const ready = jest.fn()
    h.conn.onReady(ready)
    await connectOpen(h)
    h.last().serverClose(1006)
    await flush()
    expect(h.conn.current).toMatchObject({ state: 'reconnecting', detail: 'Connection lost. Reconnecting.', attempt: 1 })
    h.fire(100)
    await flush()
    h.last().open()
    await flush()
    h.last().event('gateway.ready')
    expect(ready).toHaveBeenCalledTimes(2)
    expect(h.ticket).toHaveBeenCalledTimes(2) // fresh ticket per dial
    h.conn.dispose()
  })

  it('backs off further and reports offline after repeated ticket failures', async () => {
    const h = harness({
      ticket: async () => {
        throw new Error('ENETUNREACH')
      }
    })
    h.conn.start()
    await flush()
    expect(h.conn.current).toMatchObject({ state: 'reconnecting', attempt: 1 })
    h.fire(100)
    await flush()
    h.fire(200)
    await flush()
    h.fire(300)
    await flush()
    expect(h.conn.current).toMatchObject({ state: 'offline', attempt: 4, detail: 'Could not reach the backend.' })
    expect(h.sockets).toHaveLength(0)
    h.conn.dispose()
  })

  it('a 401 on the ticket mint means unauthorized: stop, no retry loop', async () => {
    const h = harness({
      ticket: async () => {
        throw Object.assign(new Error('401'), { status: 401 })
      }
    })
    h.conn.start()
    await flush()
    expect(h.conn.current.state).toBe('unauthorized')
    expect(h.timers.filter((t) => !t.cleared)).toHaveLength(0)
    h.conn.dispose()
  })

  it('close code 4403 while open means revoked: no retry, start() and resume() stay put', async () => {
    const h = harness()
    await connectOpen(h)
    h.last().serverClose(CLOSE_REVOKED)
    await flush()
    expect(h.conn.current).toMatchObject({ state: 'revoked', detail: 'This phone was removed from the backend.' })
    expect(h.timers.filter((t) => !t.cleared)).toHaveLength(0)
    h.conn.start()
    h.conn.resume()
    await flush()
    expect(h.sockets).toHaveLength(1)
    expect(h.ticket).toHaveBeenCalledTimes(1)
    h.conn.dispose()
  })

  it('close code 4403 during the handshake is revoked too', async () => {
    const h = harness()
    h.conn.start()
    await flush()
    h.last().serverClose(CLOSE_REVOKED)
    await flush()
    expect(h.conn.current.state).toBe('revoked')
    h.conn.dispose()
  })

  it('suspend closes the socket without reconnecting; resume dials again (G6)', async () => {
    const h = harness()
    await connectOpen(h)
    h.conn.suspend()
    await flush()
    expect(h.conn.current.state).toBe('suspended')
    expect(h.sockets[0].readyState).toBe(3)
    expect(h.timers.filter((t) => !t.cleared)).toHaveLength(0)
    h.conn.resume()
    await flush()
    expect(h.sockets).toHaveLength(2)
    // A3.2: the return from the background reads "Reconnecting…", not a cold "Connecting…".
    expect(h.conn.current.state).toBe('reconnecting')
    h.conn.dispose()
  })

  it('suspend during a pending ticket mint abandons that dial', async () => {
    let release: (t: string) => void = () => undefined
    const h = harness({ ticket: () => new Promise<string>((r) => (release = r)) })
    h.conn.start()
    await flush()
    h.conn.suspend()
    release('late')
    await flush()
    expect(h.sockets).toHaveLength(0)
    expect(h.conn.current.state).toBe('suspended')
    h.conn.dispose()
  })

  // A3.2 (Kuda 2026-10-31: "It does not resume when it goes in the foreground again").
  it('suspend during a pending ticket mint, then resume, connects (stuck `connecting` regression)', async () => {
    let release: (t: string) => void = () => undefined
    let calls = 0
    const h = harness({
      ticket: () => {
        calls += 1
        return calls === 1 ? new Promise<string>((r) => (release = r)) : Promise.resolve('fresh')
      }
    })
    h.conn.start()
    await flush()
    h.conn.suspend()
    release('late')
    await flush()
    h.conn.resume()
    await flush()
    expect(h.sockets).toHaveLength(1)
    expect(h.last().protocols).toEqual(['hermes.v1', 'ticket.fresh'])
    h.last().open()
    await flush()
    h.last().event('gateway.ready')
    await flush()
    expect(h.conn.isOpen).toBe(true)
    h.conn.dispose()
  })

  it('suspend during the socket connect, then resume, connects', async () => {
    const h = harness()
    h.conn.start()
    await flush()
    expect(h.sockets).toHaveLength(1) // connect() in flight, socket not open yet
    h.conn.suspend()
    await flush()
    h.conn.resume()
    await flush()
    expect(h.sockets).toHaveLength(2)
    h.last().open()
    await flush()
    h.last().event('gateway.ready')
    await flush()
    expect(h.conn.isOpen).toBe(true)
    h.conn.dispose()
  })

  it('suspend while open, then resume, dials at once with attempt 0 and says Reconnecting', async () => {
    const h = harness()
    await connectOpen(h)
    h.conn.suspend()
    await flush()
    h.conn.resume()
    await flush()
    expect(h.sockets).toHaveLength(2)
    expect(h.conn.current).toMatchObject({ state: 'reconnecting', detail: 'Reconnecting…', attempt: 0 })
    h.last().open()
    await flush()
    h.last().event('gateway.ready')
    await flush()
    expect(h.conn.isOpen).toBe(true)
    h.conn.dispose()
  })

  it('resume skips a pending backoff wait and dials now', async () => {
    const h = harness()
    await connectOpen(h)
    h.last().serverClose(1006)
    await flush()
    expect(h.conn.current.attempt).toBe(1)
    h.conn.resume()
    await flush()
    expect(h.sockets).toHaveLength(2)
    expect(h.conn.current.attempt).toBe(0)
    expect(h.timers.filter((t) => !t.cleared && t.ms === 100)).toHaveLength(0)
    h.conn.dispose()
  })

  it('foreground probe on a live socket keeps it and fires onResumed (no pause, no redial)', async () => {
    const h = harness()
    await connectOpen(h)
    const resumed = jest.fn()
    h.conn.onResumed(resumed)
    h.conn.resume()
    await flush()
    const ping = JSON.parse(h.last().sent[h.last().sent.length - 1])
    expect(ping.method).toBe('gateway.ping')
    h.last().frame(JSON.stringify({ jsonrpc: '2.0', id: ping.id, result: {} }))
    await flush()
    expect(resumed).toHaveBeenCalledTimes(1)
    expect(h.sockets).toHaveLength(1)
    expect(h.conn.isOpen).toBe(true)
    h.conn.dispose()
  })

  it('an older backend that answers the probe with an error is still alive', async () => {
    const h = harness()
    await connectOpen(h)
    const resumed = jest.fn()
    h.conn.onResumed(resumed)
    h.conn.resume()
    await flush()
    const ping = JSON.parse(h.last().sent[h.last().sent.length - 1])
    h.last().frame(JSON.stringify({ jsonrpc: '2.0', id: ping.id, error: { code: -32601, message: 'no such method' } }))
    await flush()
    expect(resumed).toHaveBeenCalledTimes(1)
    expect(h.sockets).toHaveLength(1)
    h.conn.dispose()
  })

  it('a frozen stale-open socket: the foreground probe times out, the link is dropped and redialled now', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] })
    try {
      const h = harness()
      await connectOpen(h)
      const ready = jest.fn()
      h.conn.onReady(ready)
      h.conn.resume()
      await flush()
      // The dead TCP socket never answers the ping.
      jest.advanceTimersByTime(4_000)
      await flush()
      await flush()
      expect(h.sockets[0].readyState).toBe(3)
      expect(h.sockets).toHaveLength(2)
      expect(h.conn.current).toMatchObject({ state: 'reconnecting', detail: 'Reconnecting…', attempt: 0 })
      // No backoff timer: the redial is immediate.
      expect(h.timers.filter((t) => !t.cleared && t.ms !== 15_000)).toHaveLength(0)
      h.last().open()
      await flush()
      h.last().event('gateway.ready')
      await flush()
      expect(h.conn.isOpen).toBe(true)
      expect(ready).toHaveBeenCalledTimes(1)
      h.conn.dispose()
    } finally {
      jest.useRealTimers()
    }
  })

  it('a socket the client already sees as closed fails the probe at once and redials', async () => {
    const h = harness()
    await connectOpen(h)
    // JS was frozen: the close event never ran, but the raw socket is gone.
    h.sockets[0].readyState = 3
    h.conn.resume()
    await flush()
    await flush()
    expect(h.sockets).toHaveLength(2)
    expect(h.conn.current.state).toBe('reconnecting')
    h.conn.dispose()
  })

  it('invalidates the socket when gateway.ready never comes', async () => {
    const h = harness()
    h.conn.start()
    await flush()
    h.last().open()
    await flush()
    expect(h.conn.isOpen).toBe(false)
    h.fire(15_000)
    await flush()
    expect(h.sockets[0].readyState).toBe(3)
    expect(h.conn.current.state).toBe('reconnecting')
    h.conn.dispose()
  })
})

// A6.1 item 4: agentbox logs `ws closed ... code=1006` from Kuda's phone every couple of minutes.
// Every close HQ makes on purpose must send 1000 with a reason the backend logs, and every close
// (ours or not) is reported for the Push diagnostics ring.
describe('close reasons (A6.1)', () => {
  it('the R-BG-1 grace suspend sends 1000 "suspend" and reports it as ours, with the open time', async () => {
    const h = harness()
    await connectOpen(h)
    h.clock.now += 120_000
    h.conn.suspend()
    await flush()
    expect(h.sockets[0].closedWith).toEqual({ code: 1000, reason: 'suspend' })
    expect(h.closes).toEqual([{ by: 'app', code: 1000, reason: 'suspend', openMs: 120_000 }])
    h.conn.dispose()
  })

  it('a backend switch or removal (dispose) says "closed"', async () => {
    const h = harness()
    await connectOpen(h)
    h.conn.dispose()
    expect(h.sockets[0].closedWith).toEqual({ code: 1000, reason: 'closed' })
    expect(h.closes.map((c) => [c.by, c.reason])).toEqual([['app', 'closed']])
  })

  it('a failed foreground probe redials with "probe_failed"; a healthy one closes nothing', async () => {
    const h = harness()
    await connectOpen(h)
    // Healthy: the backend answers the ping (an error reply still proves the link is alive).
    h.conn.resume()
    await flush()
    const ping = JSON.parse(h.sockets[0].sent[h.sockets[0].sent.length - 1]) as { id: string }
    h.sockets[0].frame(JSON.stringify({ jsonrpc: '2.0', id: ping.id, error: { code: -32601, message: 'no such method' } }))
    await flush()
    expect(h.sockets).toHaveLength(1)
    expect(h.sockets[0].closedWith).toBeNull()
    expect(h.closes).toEqual([])
    // Dead: the probe times out, so the link is replaced and the close says why.
    jest.useFakeTimers()
    try {
      h.conn.resume()
      await Promise.resolve()
      jest.advanceTimersByTime(4_000)
    } finally {
      jest.useRealTimers()
    }
    await flush()
    await flush()
    expect(h.sockets[0].closedWith).toEqual({ code: 1000, reason: 'probe_failed' })
    expect(h.closes.map((c) => [c.by, c.reason])).toEqual([['app', 'probe_failed']])
    expect(h.sockets).toHaveLength(2)
    h.conn.dispose()
  })

  it('a drop with no close frame (1006) is reported as remote, not ours', async () => {
    const h = harness()
    await connectOpen(h)
    h.clock.now += 35_000
    h.last().serverClose(1006)
    await flush()
    expect(h.closes).toEqual([{ by: 'remote', code: 1006, reason: '', openMs: 35_000 }])
    h.conn.dispose()
  })

  it('no gateway.ready in time closes with "no_ready"', async () => {
    const h = harness()
    h.conn.start()
    await flush()
    h.last().open()
    await flush()
    h.fire(15_000)
    await flush()
    expect(h.sockets[0].closedWith).toEqual({ code: 1000, reason: 'no_ready' })
    expect(h.closes).toEqual([{ by: 'app', code: 1000, reason: 'no_ready', openMs: -1 }])
    h.conn.dispose()
  })

  it('capSocket keeps an explicit code and reason (1009) and fills in a bare close()', () => {
    const raw = new FakeSocket('wss://x', [])
    const capped = capSocket(raw, 10, () => undefined, () => 'suspend')
    capped.close()
    expect(raw.closedWith).toEqual({ code: 1000, reason: 'suspend' })
    const raw2 = new FakeSocket('wss://x', [])
    capSocket(raw2, 10, () => undefined, () => 'suspend').close(4000, 'x')
    expect(raw2.closedWith).toEqual({ code: 4000, reason: 'x' })
  })
})
