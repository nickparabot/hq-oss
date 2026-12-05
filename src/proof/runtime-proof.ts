/**
 * A1 runtime proof (feasibility §9b A1, §1.1): prove the vendored gateway client runs on
 * the phone's JS runtime against a real Hermes over the dev edge.
 *
 *   env → ws-ticket → connect → gateway.ready → client.capabilities{server_requests:true}
 *       → session.list → session.create → prompt.submit + streamed message.delta → message.complete
 *
 * Auth (A1 only, "URL-remote token mode"): the operator pastes a bearer token on the device.
 * It is held in memory for the run and never stored or logged. It is NOT put in the URL
 * (SR-9; the edge returns 400 on ?token=): the app trades it for a 30 s single-use ticket at
 * POST /api/auth/ws-ticket and sends the ticket in Sec-WebSocket-Protocol (addendum-1 SA-5).
 * A2 replaces the pasted token with self-minted hardware-key tokens.
 *
 * Pure logic: transport, fetch and the gateway client are injected so Jest and the local
 * Node end-to-end harness (dev-backend/a1-local-e2e.sh) drive the same code as the app.
 */

export const WS_SUBPROTOCOL = 'hermes-gateway-v1'
export const WS_TICKET_PREFIX = 'hermes-gateway-ticket.'
export const DEFAULT_PROMPT = 'A1 runtime proof: reply with one short sentence.'

export type ProofStepName =
  | 'env'
  | 'ws-ticket'
  | 'connect'
  | 'gateway.ready'
  | 'client.capabilities'
  | 'session.list'
  | 'session.create'
  | 'prompt.stream'

export interface ProofStep {
  name: ProofStepName
  ok: boolean
  ms: number
  /** Short, content-free summary (safe to log). */
  detail: string
}

export interface ProofResult {
  ok: boolean
  steps: ProofStep[]
  /** The streamed assistant reply. Shown on screen, never logged. */
  reply: string
  deltas: number
}

/** The subset of JsonRpcGatewayClient the proof uses. */
export interface ProofGatewayClient {
  connect(wsUrl: string): Promise<void>
  on(type: string, handler: (event: { type: string; session_id?: string; payload?: unknown }) => void): () => void
  request<T>(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T>
  close(): void
}

export interface ProofDeps {
  fetch: (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<{
    ok: boolean
    status: number
    json(): Promise<unknown>
  }>
  /** Builds the gateway client; must route its socket through `socketFactory`. */
  createClient: (options: { socketFactory: (url: string) => WebSocket; connectTimeoutMs: number }) => ProofGatewayClient
  /** `new WebSocket(url, protocols)` on the platform. */
  createSocket: (url: string, protocols: string[]) => WebSocket
  now?: () => number
  onStep?: (step: ProofStep) => void
  onDelta?: (text: string) => void
}

export interface ProofInput {
  /** Backend origin, e.g. https://hq-dev.ourhost.example */
  origin: string
  token: string
  prompt?: string
  /** Allow http:// origins (Node harness on an isolated loopback only). The app never sets it. */
  allowInsecure?: boolean
  readyTimeoutMs?: number
  streamTimeoutMs?: number
}

export class ProofInputError extends Error {}

/** Validate and normalise the origin. https only unless allowInsecure. No path, query or credentials. */
export function normaliseOrigin(raw: string, allowInsecure = false): URL {
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    throw new ProofInputError('Backend URL is not a valid URL')
  }
  if (url.protocol !== 'https:' && !(allowInsecure && url.protocol === 'http:')) {
    throw new ProofInputError('Backend URL must start with https://')
  }
  if (url.username || url.password) throw new ProofInputError('Backend URL must not contain credentials')
  if (url.search || url.hash) throw new ProofInputError('Backend URL must not contain a query or fragment')
  if (url.pathname !== '/' && url.pathname !== '') throw new ProofInputError('Backend URL must be an origin (no path)')
  return url
}

export function wsUrlFor(origin: URL): string {
  return `${origin.protocol === 'https:' ? 'wss:' : 'ws:'}//${origin.host}/api/ws`
}

/** The token is only ever sent as a bearer header; reject anything that could smuggle more. */
export function validateToken(token: string): string {
  const t = token.trim()
  if (!t) throw new ProofInputError('Paste the A1 test token first')
  if (t.length > 4096 || !/^[A-Za-z0-9._~+/=-]+$/.test(t)) throw new ProofInputError('Token has unexpected characters')
  return t
}

/** §1.1: the RN runtime pieces the vendored client relies on. */
export function checkRuntimeEnv(): { ok: boolean; detail: string } {
  const g = globalThis as unknown as Record<string, unknown>
  const ws = g.WebSocket as { OPEN?: number } | undefined
  const checks: [string, boolean][] = [
    ['WebSocket', typeof ws === 'function'],
    ['WebSocket.OPEN=1', ws?.OPEN === 1],
    ['URL', (() => {
      try {
        return new URL('wss://example.invalid:443/api/ws?a=1').protocol === 'wss:'
      } catch {
        return false
      }
    })()],
    ['TextEncoder', typeof g.TextEncoder === 'function'],
    ['AbortController', typeof g.AbortController === 'function']
  ]
  const failed = checks.filter(([, ok]) => !ok).map(([n]) => n)
  return { ok: failed.length === 0, detail: failed.length ? `missing: ${failed.join(', ')}` : checks.map(([n]) => n).join(' ') }
}

function errorText(error: unknown): string {
  const msg = error instanceof Error ? error.message : String(error)
  // Never echo anything token-shaped back to the screen or a log.
  return msg.replace(/[A-Za-z0-9_-]{24,}(\.[A-Za-z0-9_-]{16,}){0,2}/g, '[redacted]').slice(0, 300)
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what}: no answer within ${ms} ms`)), ms)
    promise.then(
      (v) => {
        clearTimeout(timer)
        resolve(v)
      },
      (e: unknown) => {
        clearTimeout(timer)
        reject(e)
      }
    )
  })
}

export async function runRuntimeProof(input: ProofInput, deps: ProofDeps): Promise<ProofResult> {
  const now = deps.now ?? (() => Date.now())
  const steps: ProofStep[] = []
  const result: ProofResult = { ok: false, steps, reply: '', deltas: 0 }
  const readyTimeoutMs = input.readyTimeoutMs ?? 15_000
  const streamTimeoutMs = input.streamTimeoutMs ?? 90_000

  const record = (name: ProofStepName, ok: boolean, started: number, detail: string) => {
    const step = { name, ok, ms: Math.max(0, now() - started), detail }
    steps.push(step)
    deps.onStep?.(step)
    return ok
  }

  const run = async <T>(name: ProofStepName, fn: () => Promise<{ value: T; detail: string }>): Promise<T | undefined> => {
    const started = now()
    try {
      const { value, detail } = await fn()
      record(name, true, started, detail)
      return value
    } catch (error) {
      record(name, false, started, errorText(error))
      return undefined
    }
  }

  // Inputs are validated before anything leaves the phone.
  const origin = normaliseOrigin(input.origin, input.allowInsecure)
  const token = validateToken(input.token)

  const envStarted = now()
  const env = checkRuntimeEnv()
  if (!record('env', env.ok, envStarted, env.detail)) return result

  const ticket = await run('ws-ticket', async () => {
    const res = await deps.fetch(`${origin.origin}/api/auth/ws-ticket`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: '{}'
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const body = (await res.json()) as { ticket?: unknown; ttl_seconds?: unknown }
    if (typeof body.ticket !== 'string' || !/^[A-Za-z0-9_-]{32,64}$/.test(body.ticket)) {
      throw new Error('response has no well-formed ticket')
    }
    return { value: body.ticket, detail: `ticket minted, ttl ${String(body.ttl_seconds ?? '?')} s` }
  })
  if (ticket === undefined) return result

  let offeredProtocols: string[] = []
  const client = deps.createClient({
    connectTimeoutMs: 15_000,
    socketFactory: (url) => {
      offeredProtocols = [WS_SUBPROTOCOL, `${WS_TICKET_PREFIX}${ticket}`]
      return deps.createSocket(url, offeredProtocols)
    }
  })

  let resolveReady: (payload: unknown) => void = () => {}
  const ready = new Promise<unknown>((resolve) => {
    resolveReady = resolve
  })
  const unsubs = [client.on('gateway.ready', (event) => resolveReady(event.payload))]

  try {
    const connected = await run('connect', async () => {
      await client.connect(wsUrlFor(origin))
      return { value: true, detail: `open ${wsUrlFor(origin)} (ticket in subprotocol, ${offeredProtocols.length} offered)` }
    })
    if (!connected) return result

    const readyPayload = await run('gateway.ready', async () => {
      const payload = (await withTimeout(ready, readyTimeoutMs, 'gateway.ready')) as { replay_epoch?: unknown } | undefined
      return { value: payload ?? {}, detail: `replay_epoch ${typeof payload?.replay_epoch === 'string' ? 'present' : 'absent'}` }
    })
    if (!readyPayload) return result

    const caps = await run('client.capabilities', async () => {
      const r = await client.request<{ server_requests?: unknown }>('client.capabilities', { server_requests: true })
      const kinds = Array.isArray(r?.server_requests) ? (r.server_requests as unknown[]).map(String) : []
      return { value: kinds, detail: `server_requests: ${kinds.length ? kinds.join(', ') : '(none)'}` }
    })
    if (!caps) return result

    const sessions = await run('session.list', async () => {
      const r = await client.request<{ sessions?: unknown }>('session.list', { limit: 20 })
      if (!Array.isArray(r?.sessions)) throw new Error('result has no sessions array')
      return { value: r.sessions, detail: `${r.sessions.length} session(s)` }
    })
    if (!sessions) return result

    const sessionId = await run('session.create', async () => {
      const r = await client.request<{ session_id?: unknown }>('session.create', { source: 'hq-a1-proof' })
      if (typeof r?.session_id !== 'string' || !r.session_id) throw new Error('result has no session_id')
      return { value: r.session_id, detail: 'live session created' }
    })
    if (!sessionId) return result

    const streamed = await run('prompt.stream', async () => {
      let firstDeltaAt = 0
      const started = now()
      const done = new Promise<string>((resolve, reject) => {
        unsubs.push(
          client.on('message.delta', (event) => {
            if (event.session_id && event.session_id !== sessionId) return
            const text = (event.payload as { text?: unknown } | undefined)?.text
            if (typeof text !== 'string') return
            if (!firstDeltaAt) firstDeltaAt = now()
            result.deltas += 1
            result.reply += text
            deps.onDelta?.(text)
          }),
          client.on('message.complete', (event) => {
            if (event.session_id && event.session_id !== sessionId) return
            const p = (event.payload ?? {}) as { text?: unknown; error?: unknown; status?: unknown }
            if (typeof p.error === 'string' && p.error) reject(new Error(`turn error: ${p.error}`))
            else resolve(typeof p.status === 'string' ? p.status : 'complete')
          }),
          client.on('error', (event) => {
            if (event.session_id && event.session_id !== sessionId) return
            const m = (event.payload as { message?: unknown } | undefined)?.message
            reject(new Error(`gateway error: ${typeof m === 'string' ? m : 'unknown'}`))
          })
        )
      })
      await client.request('prompt.submit', { session_id: sessionId, text: input.prompt ?? DEFAULT_PROMPT })
      const status = await withTimeout(done, streamTimeoutMs, 'message.complete')
      if (result.deltas === 0) throw new Error(`turn ${status} but no message.delta was streamed`)
      const ttfd = firstDeltaAt ? firstDeltaAt - started : 0
      return { value: true, detail: `${result.deltas} delta(s), ${result.reply.length} chars, first delta ${ttfd} ms, ${status}` }
    })
    result.ok = Boolean(streamed)
    return result
  } finally {
    for (const u of unsubs) u()
    client.close()
  }
}
