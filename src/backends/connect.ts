/**
 * "Check connection" for a paired backend: device token → ws-ticket → /api/ws with the ticket
 * subprotocol (SR-9) → first frame gateway.ready → close. Also tells a revoked phone apart:
 * a 401 on the ticket, or close code 4403 on the socket (pairing.md §7).
 */
import { BackendHttpError, CLOSE_REVOKED, DeviceClient } from './client'

export interface SocketLike {
  onopen: ((ev: unknown) => void) | null
  onmessage: ((ev: { data: unknown }) => void) | null
  onclose: ((ev: { code: number }) => void) | null
  onerror: ((ev: unknown) => void) | null
  readonly protocol: string
  close(code?: number): void
}

export type ConnectOutcome =
  | { ok: true; ms: number; subprotocol: string }
  | { ok: false; reason: 'unauthorized' | 'revoked' | 'network' | 'timeout' | 'protocol'; detail: string }

export async function checkConnection(
  client: DeviceClient,
  createSocket: (url: string, protocols: string[]) => SocketLike,
  { timeoutMs = 20_000, nowMs = () => Date.now() } = {}
): Promise<ConnectOutcome> {
  const started = nowMs()
  let ticket: string
  try {
    ticket = await client.wsTicket()
  } catch (error) {
    if (error instanceof BackendHttpError && error.status === 401) {
      return { ok: false, reason: 'unauthorized', detail: 'The backend refused this phone (revoked, still pending, or the phone clock is wrong).' }
    }
    if (error instanceof BackendHttpError) return { ok: false, reason: 'protocol', detail: error.message }
    return { ok: false, reason: 'network', detail: 'Could not reach the backend.' }
  }
  return new Promise<ConnectOutcome>((resolve) => {
    let done = false
    const finish = (outcome: ConnectOutcome) => {
      if (done) return
      done = true
      clearTimeout(timer)
      try {
        socket.close(1000)
      } catch {
        // already closed
      }
      resolve(outcome)
    }
    const socket = createSocket(client.wsUrl(), DeviceClient.wsProtocols(ticket))
    const timer = setTimeout(() => finish({ ok: false, reason: 'timeout', detail: 'No gateway.ready within 20 s.' }), timeoutMs)
    socket.onmessage = (ev) => {
      const text = typeof ev.data === 'string' ? ev.data : ''
      if (text.includes('gateway.ready')) finish({ ok: true, ms: nowMs() - started, subprotocol: socket.protocol })
      else finish({ ok: false, reason: 'protocol', detail: 'The first frame was not gateway.ready.' })
    }
    socket.onclose = (ev) =>
      finish(
        ev.code === CLOSE_REVOKED
          ? { ok: false, reason: 'revoked', detail: 'The backend revoked this phone (close 4403).' }
          : { ok: false, reason: 'network', detail: `The socket closed (code ${ev.code}).` }
      )
    socket.onerror = () => finish({ ok: false, reason: 'network', detail: 'The WebSocket failed to open.' })
  })
}
