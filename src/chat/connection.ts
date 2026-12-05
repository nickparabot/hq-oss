/**
 * One live gateway socket to one paired backend (PRD 5.3, AC-9, AC-58, AC-68, G6).
 *
 *  - Auth: fresh device token → ws-ticket → /api/ws with the ticket as a subprotocol (SR-9).
 *  - Frames over `maxFrameBytes` close THIS connection with an error, never the app (AC-68).
 *  - Reconnect with jittered backoff; replay is the vendored client's `session.events.since`,
 *    open server requests come back through `open_requests` (AC-58). Close code 4403 or a 401
 *    on the ticket means this phone was revoked: stop, never retry in a loop.
 *  - No background socket beyond a short grace (G6, AC-80 as amended by R-BG-1): the owner calls
 *    `suspend()` when the grace after leaving the app runs out and `resume()` when the app
 *    returns. `resume()` dials at once (no backoff). If the link still says open, it is probed
 *    first: Android can freeze JS in the background, so a socket that looks open may be dead.
 *  - Every close HQ makes on purpose sends 1000 with a short reason (`suspend`, `closed`,
 *    `probe_failed`, `no_ready`, ...), so the backend log tells our closes apart from a dropped
 *    network or a killed process (1006). Each close is reported to `onClosed` for the diagnostics
 *    ring (A6.1).
 *
 * Pure TS with injected deps; the Node e2e harness runs it against a real dashboard.
 */
import type { ConnectionState, GatewayClientOptions, GatewayEvent, JsonRpcGatewayClient } from '../hermes/shared/src/json-rpc-gateway'
import type { ServerRequestHandler } from '../hermes/shared/src/json-rpc-channel'

/** Default frame cap: far below the server's 384 MiB, far above any sane transcript page. */
export const DEFAULT_MAX_FRAME_BYTES = 16 * 1024 * 1024
/** Attachment cap per backend (A5 uses it; PRD 7: client cap 25 MiB for files). */
export const DEFAULT_MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024
export const CLOSE_REVOKED = 4403
export const CLOSE_TOO_BIG = 1009

export type LinkState = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'offline' | 'unauthorized' | 'revoked' | 'suspended'

export interface LinkStatus {
  state: LinkState
  /** Human sentence for the banner; never contains tokens or content. */
  detail: string
  /** ms from connect start to gateway.ready, for the last successful connect. */
  readyMs?: number
  attempt: number
}

/** The subset of a browser/RN WebSocket the gateway client touches. */
export interface RawSocket {
  readonly readyState: number
  readonly protocol?: string
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(type: string, listener: (ev: never) => void, options?: unknown): void
  removeEventListener(type: string, listener: (ev: never) => void): void
}

export type SocketFactory = (url: string, protocols: string[]) => RawSocket

/** Who closed a socket: HQ on purpose (`reason` says why) or the other side / the network. */
export interface CloseInfo {
  by: 'app' | 'remote'
  code: number
  reason: string
  /** ms the link was open (gateway.ready to close); -1 when it never got ready. */
  openMs: number
}

/** The reasons HQ closes a socket itself (sent in the close frame; the backend logs them). */
export type CloseReason = 'suspend' | 'closed' | 'probe_failed' | 'reconnect' | 'no_ready' | 'too_big' | 'gateway'

export interface TicketSource {
  wsTicket(): Promise<string>
  wsUrl(): string
}

export interface ConnectionDeps {
  client: TicketSource
  createSocket: SocketFactory
  createGateway: (options: GatewayClientOptions) => JsonRpcGatewayClient
  maxFrameBytes?: number
  wsProtocols: (ticket: string) => string[]
  nowMs?: () => number
  backoffMs?: (attempt: number) => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
  /** Every close of this link's socket, ours or theirs (diagnostics). Must not throw. */
  onClosed?: (info: CloseInfo) => void
}

/** Is this error an HTTP 401 from the ticket mint? (BackendHttpError, duck-typed.) */
function isUnauthorized(error: unknown): boolean {
  return !!error && typeof error === 'object' && (error as { status?: unknown }).status === 401
}

/**
 * Frame size for the cap. Strings count UTF-16 code units, not bytes (Security A3 N-5), and by
 * the time a frame gets here React Native has already buffered all of it: the cap protects the
 * JSON parser and the app's state from a huge frame, not memory. That fits the threat model (an
 * authenticated backend misbehaving); the edge's own limit protects memory.
 */
function frameSize(data: unknown): number {
  if (typeof data === 'string') return data.length
  if (data && typeof data === 'object' && typeof (data as { byteLength?: unknown }).byteLength === 'number') return (data as { byteLength: number }).byteLength
  return 0
}

/**
 * Wrap a socket so oversized frames never reach the JSON parser: the frame is dropped, the
 * socket closed with 1009, and `onOversize` reports it.
 *
 * A close without a code (the vendored gateway client calls a bare `close()`) goes out as 1000
 * with the reason `closeReason()` gives, so the backend can log why HQ hung up.
 */
export function capSocket(socket: RawSocket, maxBytes: number, onOversize: (size: number) => void, closeReason?: () => string): RawSocket {
  const wrapped = new Map<unknown, (ev: { data?: unknown }) => void>()
  let tripped = false
  return {
    get readyState() {
      return socket.readyState
    },
    get protocol() {
      return socket.protocol
    },
    send: (data) => socket.send(data),
    close: (code, reason) => {
      if (code === undefined && closeReason) socket.close(1000, closeReason())
      else socket.close(code, reason)
    },
    addEventListener(type, listener, options) {
      if (type !== 'message') {
        socket.addEventListener(type, listener, options)
        return
      }
      const guard = (ev: { data?: unknown }) => {
        if (tripped) return
        const size = frameSize(ev?.data)
        if (size > maxBytes) {
          tripped = true
          onOversize(size)
          try {
            socket.close(CLOSE_TOO_BIG, 'frame too large')
          } catch {
            // already closing
          }
          return
        }
        ;(listener as (ev: unknown) => void)(ev)
      }
      wrapped.set(listener, guard)
      socket.addEventListener(type, guard as (ev: never) => void, options)
    },
    removeEventListener(type, listener) {
      const guard = wrapped.get(listener)
      if (guard) {
        wrapped.delete(listener)
        socket.removeEventListener(type, guard as (ev: never) => void)
      } else {
        socket.removeEventListener(type, listener)
      }
    }
  }
}

const READY_TIMEOUT_MS = 15_000
/** Foreground probe of a link that still says open (R-BG-1): no answer in this time = dead. */
export const PROBE_TIMEOUT_MS = 4_000
const RECONNECTING = 'Reconnecting…'

/** A JSON-RPC error response (it has a numeric code) still proves the socket is alive. */
function isServerAnswer(error: unknown): boolean {
  return !!error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'number'
}

export class BackendConnection {
  private readonly deps: ConnectionDeps
  readonly gateway: JsonRpcGatewayClient
  private status: LinkStatus = { state: 'idle', detail: '', attempt: 0 }
  private readonly statusHandlers = new Set<(s: LinkStatus) => void>()
  private readonly readyHandlers = new Set<() => void>()
  private readonly resumedHandlers = new Set<() => void>()
  /** Swallow the close our own invalidate() causes (the redial is already under way). */
  private quiet = false
  private probing = false
  private wanted = false
  private connecting = false
  private timer: unknown = null
  private startedAt = 0
  private lastCloseCode = 0
  private oversize = false
  private generation = 0
  /** Why the close under way is ours (set only around our own close calls). */
  private intent: CloseReason | null = null
  /** When this link last became ready (0 = not since the last dial). */
  private readyAt = 0

  constructor(deps: ConnectionDeps) {
    this.deps = deps
    let pendingProtocols: string[] = []
    this.gateway = deps.createGateway({
      socketFactory: (url: string) => {
        const raw = deps.createSocket(url, pendingProtocols)
        return capSocket(
          raw,
          deps.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES,
          () => {
            this.oversize = true
          },
          () => {
            // A bare close() from the gateway client: ours. Report it here, where it really happens.
            const reason = this.intent ?? 'gateway'
            this.report({ by: 'app', code: 1000, reason, openMs: this.openMs() })
            return reason
          }
        ) as unknown as WebSocket
      },
      onSocketClose: (event: { code: number }) => {
        this.lastCloseCode = event.code
        if (this.oversize) this.report({ by: 'app', code: event.code, reason: 'too_big', openMs: this.openMs() })
        else this.report({ by: 'remote', code: event.code, reason: '', openMs: this.openMs() })
        this.readyAt = 0
        return false
      },
      requestIdPrefix: 'hq'
    })
    this.setProtocols = (p) => {
      pendingProtocols = p
    }
    this.gateway.onState((state: ConnectionState) => this.onGatewayState(state))
    this.gateway.on('gateway.ready', () => this.handleReady())
  }

  private setProtocols: (protocols: string[]) => void

  private openMs(): number {
    return this.readyAt ? Math.max(0, this.now() - this.readyAt) : -1
  }

  private report(info: CloseInfo): void {
    try {
      this.deps.onClosed?.(info)
    } catch {
      // diagnostics must never break the link
    }
  }

  private handleReady(): void {
    this.readyAt = this.now()
    this.clearTimer()
    this.setStatus({ state: 'open', detail: '', readyMs: this.now() - this.startedAt, attempt: 0 })
    for (const h of this.readyHandlers) h()
  }

  get current(): LinkStatus {
    return this.status
  }

  onStatus(handler: (s: LinkStatus) => void): () => void {
    this.statusHandlers.add(handler)
    handler(this.status)
    return () => this.statusHandlers.delete(handler)
  }

  /** Fires on every gateway.ready (first connect and each reconnect). */
  onReady(handler: () => void): () => void {
    this.readyHandlers.add(handler)
    return () => this.readyHandlers.delete(handler)
  }

  /**
   * Fires when the app came back and the probe found the SAME socket still alive (no
   * gateway.ready follows). Owners catch up here: events since the last seq, open requests.
   */
  onResumed(handler: () => void): () => void {
    this.resumedHandlers.add(handler)
    return () => this.resumedHandlers.delete(handler)
  }

  on(type: string, handler: (event: GatewayEvent) => void): () => void {
    return this.gateway.on(type as never, handler as never)
  }

  onAny(handler: (event: GatewayEvent) => void): () => void {
    return this.gateway.onAny(handler)
  }

  onRequest(handler: ServerRequestHandler): () => void {
    return this.gateway.onRequest(handler)
  }

  request<T>(method: string, params: Record<string, unknown> = {}, timeoutMs?: number): Promise<T> {
    return this.gateway.request<T>(method, params, timeoutMs)
  }

  get isOpen(): boolean {
    return this.status.state === 'open'
  }

  /** Start (or keep) the socket up. Idempotent. */
  start(): void {
    if (this.status.state === 'revoked') return
    this.wanted = true
    if (this.status.state === 'open' || this.connecting) return
    this.clearTimer()
    void this.dial()
  }

  /** The grace after leaving the app ran out (G6, R-BG-1): close, no reconnect until resume(). */
  suspend(reason: CloseReason = 'suspend'): void {
    this.wanted = false
    this.abandon()
    this.withoutRetry(() => this.gateway.close(), reason)
    if (this.status.state !== 'revoked') this.setStatus({ state: 'suspended', detail: '', attempt: 0 })
  }

  /**
   * The app is in front again (or the user tapped Retry). Never waits for a backoff: a link that
   * is down dials now with attempt 0; a link that says open is probed and redialled if dead.
   */
  resume(): void {
    if (this.status.state === 'revoked') return
    this.wanted = true
    if (this.status.state === 'open') {
      void this.probe()
      return
    }
    if (this.connecting) return // a dial of the current generation is already under way
    this.redial()
  }

  /** Forget this connection for good (backend removed). */
  dispose(): void {
    this.suspend('closed')
    this.statusHandlers.clear()
    this.readyHandlers.clear()
    this.resumedHandlers.clear()
  }

  /**
   * Drop every in-flight dial, probe and timer. Any path that bumps the generation MUST clear
   * `connecting` too: dial()'s finally only resets it for its own generation, so a suspend
   * mid-dial used to leave it true for good and every later start()/resume() returned early.
   */
  private abandon(): void {
    this.clearTimer()
    this.generation += 1
    this.connecting = false
    this.probing = false
  }

  /** Run a close of our own without the closed-path scheduling a backoff retry. */
  private withoutRetry(fn: () => void, reason: CloseReason): void {
    this.quiet = true
    this.intent = reason
    try {
      fn()
    } finally {
      this.quiet = false
      this.intent = null
      this.readyAt = 0
    }
  }

  /** Close whatever is there and dial now, as a fresh first attempt. */
  private redial(reason: CloseReason = 'reconnect'): void {
    this.abandon()
    this.withoutRetry(() => this.gateway.invalidate('reconnecting'), reason)
    void this.dial(true)
  }

  /** Is the open socket really alive? One cheap gateway request with a short timeout. */
  private async probe(): Promise<void> {
    if (this.probing) return
    this.probing = true
    const gen = this.generation
    let alive: boolean
    try {
      await this.gateway.request('gateway.ping', {}, PROBE_TIMEOUT_MS)
      alive = true
    } catch (error) {
      alive = isServerAnswer(error)
    }
    if (gen !== this.generation) return // abandon() or a new dial owns the link now
    this.probing = false
    if (!this.wanted) return
    if (!alive) {
      this.redial('probe_failed')
      return
    }
    if (this.status.state !== 'open') return // closed meanwhile; the closed path owns it
    for (const h of this.resumedHandlers) h()
  }

  private now(): number {
    return this.deps.nowMs?.() ?? Date.now()
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      ;(this.deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>)))(this.timer)
      this.timer = null
    }
  }

  private setStatus(next: LinkStatus): void {
    this.status = next
    for (const h of this.statusHandlers) h(next)
  }

  private async dial(resuming = false): Promise<void> {
    const gen = ++this.generation
    this.connecting = true
    this.probing = false
    this.oversize = false
    this.lastCloseCode = 0
    this.startedAt = this.now()
    const attempt = this.status.attempt
    if (resuming) this.setStatus({ state: 'reconnecting', detail: RECONNECTING, attempt: 0 })
    // A retry keeps the reason it is retrying ("Could not reach the backend.") on the banner.
    else this.setStatus({ state: attempt > 0 ? 'reconnecting' : 'connecting', detail: attempt > 0 ? this.status.detail : '', attempt })
    try {
      const ticket = await this.deps.client.wsTicket()
      if (gen !== this.generation || !this.wanted) return
      this.setProtocols(this.deps.wsProtocols(ticket))
      await this.gateway.connect(this.deps.client.wsUrl())
      if (gen !== this.generation) return
      // 'open' is declared on gateway.ready (onReady); guard against a gateway that never says it.
      const readyGen = gen
      this.timer = (this.deps.setTimer ?? setTimeout)(() => {
        this.timer = null
        if (readyGen === this.generation && this.status.state !== 'open') {
          this.intent = 'no_ready'
          try {
            this.gateway.invalidate('no gateway.ready')
          } finally {
            this.intent = null
          }
        }
      }, READY_TIMEOUT_MS)
    } catch (error) {
      if (gen !== this.generation) return
      if (this.lastCloseCode === CLOSE_REVOKED) {
        this.markRevoked()
        return
      }
      if (isUnauthorized(error)) {
        this.wanted = false
        this.setStatus({ state: 'unauthorized', detail: 'The backend refused this phone. It may have been removed, or the phone clock is wrong.', attempt: 0 })
        return
      }
      this.scheduleRetry('Could not reach the backend.')
    } finally {
      if (gen === this.generation) this.connecting = false
    }
  }

  private onGatewayState(state: ConnectionState): void {
    if (state !== 'closed' && state !== 'error') return
    if (this.connecting || this.quiet) return // dial() handles connect failures
    if (this.lastCloseCode === CLOSE_REVOKED) {
      this.markRevoked()
      return
    }
    if (!this.wanted) return
    this.scheduleRetry(this.oversize ? 'The backend sent a message larger than this phone accepts. Reconnecting.' : 'Connection lost. Reconnecting.')
  }

  private markRevoked(): void {
    this.wanted = false
    this.clearTimer()
    this.setStatus({ state: 'revoked', detail: 'This phone was removed from the backend.', attempt: 0 })
  }

  private scheduleRetry(detail: string): void {
    if (!this.wanted) return
    this.clearTimer()
    const attempt = this.status.attempt + 1
    const delay = this.deps.backoffMs?.(attempt - 1) ?? Math.min(15_000, 500 * 2 ** Math.min(attempt - 1, 5))
    this.setStatus({ state: attempt > 3 ? 'offline' : 'reconnecting', detail, attempt })
    this.timer = (this.deps.setTimer ?? setTimeout)(() => {
      this.timer = null
      if (this.wanted) void this.dial()
    }, delay)
  }
}
