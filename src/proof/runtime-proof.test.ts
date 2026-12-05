import { createGatewayClient } from '../hermes'
import {
  checkRuntimeEnv,
  normaliseOrigin,
  ProofInputError,
  runRuntimeProof,
  validateToken,
  WS_SUBPROTOCOL,
  WS_TICKET_PREFIX,
  type ProofDeps
} from './runtime-proof'

const TICKET = 'T'.repeat(43)
// A fake, unsigned token in the hq-device JWS shape, assembled at runtime (no JWT literal in the tree).
const b64url = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url')
const TOKEN = `${b64url({ alg: 'ES256', typ: 'hq-device+jwt' })}.${b64url({ sub: 'a1-test:fake' })}.${'s'.repeat(86)}`

type Listener = (event: { data?: unknown; code?: number }) => void

/** A WebSocket double that speaks the tui_gateway JSON-RPC wire like a v0.23.2 backend. */
class FakeGatewaySocket {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3
  readyState = 0
  sent: { id: string; method: string; params: Record<string, unknown> }[] = []
  private listeners = new Map<string, Set<Listener>>()

  constructor(
    readonly url: string,
    readonly protocols: string[],
    private readonly behaviour: { failTurn?: boolean; noDeltas?: boolean } = {}
  ) {
    setTimeout(() => {
      this.readyState = 1
      this.emit('open', {})
      this.event({ type: 'gateway.ready', payload: { replay_epoch: 'epoch-1', change_events: false, skin: {} } })
    }, 0)
  }

  addEventListener(type: string, fn: Listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set())
    this.listeners.get(type)!.add(fn)
  }
  removeEventListener(type: string, fn: Listener) {
    this.listeners.get(type)?.delete(fn)
  }
  close() {
    this.readyState = 3
  }
  send(text: string) {
    const frame = JSON.parse(text) as { id: string; method: string; params: Record<string, unknown> }
    this.sent.push(frame)
    const reply = (result: unknown) => setTimeout(() => this.emit('message', { data: JSON.stringify({ jsonrpc: '2.0', id: frame.id, result }) }), 0)
    switch (frame.method) {
      case 'client.capabilities':
        return reply({ server_requests: ['approval.request', 'clarify.request'], declines_not_shown: true })
      case 'session.list':
        return reply({ sessions: [{ id: 's-old', title: 'old' }] })
      case 'session.create':
        return reply({ session_id: 'sid-1', stored_session_id: 'st-1', message_count: 0, messages: [], info: {} })
      case 'prompt.submit':
        reply({ status: 'queued' })
        setTimeout(() => {
          if (!this.behaviour.noDeltas) {
            for (const text of ['hq-dev ', 'stub ', 'reply.']) this.event({ type: 'message.delta', session_id: 'sid-1', payload: { text } })
            this.event({ type: 'message.delta', session_id: 'other', payload: { text: 'NOT OURS' } })
          }
          this.event({
            type: 'message.complete',
            session_id: 'sid-1',
            payload: this.behaviour.failTurn ? { error: 'model unreachable' } : { status: 'complete', text: 'hq-dev stub reply.' }
          })
        }, 5)
        return
      default:
        return reply({})
    }
  }
  private event(params: Record<string, unknown>) {
    this.emit('message', { data: JSON.stringify({ jsonrpc: '2.0', method: 'event', params }) })
  }
  private emit(type: string, event: { data?: unknown; code?: number }) {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event)
  }
}

function deps(over: Partial<ProofDeps> & { behaviour?: { failTurn?: boolean; noDeltas?: boolean }; status?: number } = {}) {
  const sockets: FakeGatewaySocket[] = []
  const calls: { url: string; init: { method: string; headers: Record<string, string>; body?: string } }[] = []
  const d: ProofDeps = {
    fetch: async (url, init) => {
      calls.push({ url, init })
      const status = over.status ?? 200
      return { ok: status === 200, status, json: async () => ({ ticket: TICKET, ttl_seconds: 30 }) }
    },
    // The REAL vendored client, so this test exercises @hermes/shared's wire handling.
    createClient: (options) => createGatewayClient({ ...options, heartbeatIntervalMs: 60_000 }) as never,
    createSocket: (url, protocols) => {
      const s = new FakeGatewaySocket(url, protocols, over.behaviour)
      sockets.push(s)
      return s as unknown as WebSocket
    },
    ...over
  }
  return { d, sockets, calls }
}

const realWebSocket = globalThis.WebSocket
beforeAll(() => {
  ;(globalThis as { WebSocket: unknown }).WebSocket = FakeGatewaySocket
})
afterAll(() => {
  ;(globalThis as { WebSocket: unknown }).WebSocket = realWebSocket
})

describe('runRuntimeProof', () => {
  it('runs ws-ticket → ready → capabilities → session.list → one streamed prompt', async () => {
    const { d, sockets, calls } = deps()
    const r = await runRuntimeProof({ origin: 'https://hq-dev.ourhost.example', token: TOKEN }, d)

    expect(r.steps.map((s) => [s.name, s.ok])).toEqual([
      ['env', true],
      ['ws-ticket', true],
      ['connect', true],
      ['gateway.ready', true],
      ['client.capabilities', true],
      ['session.list', true],
      ['session.create', true],
      ['prompt.stream', true]
    ])
    expect(r.ok).toBe(true)
    expect(r.reply).toBe('hq-dev stub reply.')
    expect(r.deltas).toBe(3)
    expect(r.steps.find((s) => s.name === 'client.capabilities')?.detail).toContain('approval.request')

    // Token only ever rides the bearer header of the ticket mint; never a URL.
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe('https://hq-dev.ourhost.example/api/auth/ws-ticket')
    expect(calls[0].init.headers.Authorization).toBe(`Bearer ${TOKEN}`)
    expect(sockets[0].url).toBe('wss://hq-dev.ourhost.example/api/ws')
    expect(sockets[0].url).not.toContain('token')
    expect(sockets[0].protocols).toEqual([WS_SUBPROTOCOL, `${WS_TICKET_PREFIX}${TICKET}`])
    expect(sockets[0].protocols.join()).not.toContain(TOKEN)

    const caps = sockets[0].sent.filter((f) => f.method === 'client.capabilities')
    expect(caps.length).toBeGreaterThanOrEqual(1)
    expect(caps.every((f) => f.params.server_requests === true)).toBe(true)
    expect(sockets[0].sent.find((f) => f.method === 'prompt.submit')?.params.session_id).toBe('sid-1')
    // No step detail carries the token or the ticket.
    expect(JSON.stringify(r.steps)).not.toContain(TOKEN)
    expect(JSON.stringify(r.steps)).not.toContain(TICKET)
  })

  it('stops at ws-ticket when the backend refuses the token', async () => {
    const { d, sockets } = deps({ status: 401 })
    const r = await runRuntimeProof({ origin: 'https://hq-dev.ourhost.example', token: TOKEN }, d)
    expect(r.ok).toBe(false)
    expect(r.steps.at(-1)).toMatchObject({ name: 'ws-ticket', ok: false, detail: 'HTTP 401' })
    expect(sockets).toHaveLength(0)
  })

  it('fails prompt.stream on a turn error and on a turn with no deltas', async () => {
    const a = await runRuntimeProof({ origin: 'https://h.example', token: TOKEN }, deps({ behaviour: { failTurn: true } }).d)
    expect(a.steps.at(-1)).toMatchObject({ name: 'prompt.stream', ok: false })
    expect(a.steps.at(-1)?.detail).toContain('model unreachable')
    const b = await runRuntimeProof({ origin: 'https://h.example', token: TOKEN }, deps({ behaviour: { noDeltas: true } }).d)
    expect(b.steps.at(-1)?.detail).toContain('no message.delta')
  })
})

describe('input validation', () => {
  it('accepts only an https origin with no path, query or credentials', () => {
    expect(normaliseOrigin('https://hq-dev.ourhost.example').host).toBe('hq-dev.ourhost.example')
    expect(normaliseOrigin('https://hq-dev.ourhost.example/').host).toBe('hq-dev.ourhost.example')
    for (const bad of ['http://hq-dev.ourhost.example', 'https://u:p@h.example', 'https://h.example/?token=x', 'https://h.example/api', 'nope']) {
      expect(() => normaliseOrigin(bad)).toThrow(ProofInputError)
    }
    expect(normaliseOrigin('http://127.0.0.1:9119', true).port).toBe('9119')
  })

  it('rejects empty or odd tokens', () => {
    expect(() => validateToken('  ')).toThrow(ProofInputError)
    expect(() => validateToken('a b')).toThrow(ProofInputError)
    expect(() => validateToken('x\r\nHost: evil')).toThrow(ProofInputError)
    expect(validateToken(` ${TOKEN} `)).toBe(TOKEN)
  })

  it('reports the §1.1 runtime pieces', () => {
    expect(checkRuntimeEnv()).toMatchObject({ ok: true })
  })
})
