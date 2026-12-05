/**
 * Re-attach every session that waits on a human, so their open requests reach this phone
 * (reconnect replay + cold start, feasibility A4 done-criterion; PRD D-8 Inbox v0).
 *
 * `session.active_list` names the live sessions of the backend process with status `waiting`
 * when a server→client request is open (tui_gateway/server.py::_session_live_status).
 * `session.activate {omit_messages}` attaches this socket as one more viewer (it never displaces
 * Desktop: session_lifecycle._rebind_live_transport) and answers with `open_requests`, which the
 * vendored channel re-delivers to the RequestCenter with `replayed: true` before the call
 * resolves. When every waiting session answered, what is still stale ended elsewhere.
 */
import type { RequestCenter } from '../chat/requests'

export interface Rpc {
  request<T = unknown>(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T>
}

export interface LiveSessionInfo {
  /** Live gateway session id (what server requests carry as session_id). */
  id: string
  /** Stored session id (opens the chat). */
  storedId: string
  title: string
  status: string
}

export const MAX_ACTIVATE = 25

function str(v: unknown, max = 300): string {
  return typeof v === 'string' ? v.slice(0, max) : ''
}

export async function liveSessions(rpc: Rpc): Promise<LiveSessionInfo[]> {
  const r = await rpc.request<{ sessions?: unknown[] }>('session.active_list', {}, 20_000)
  return (Array.isArray(r?.sessions) ? r.sessions : []).flatMap((raw) => {
    const s = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
    const id = str(s.id, 200)
    return id ? [{ id, storedId: str(s.session_key, 200) || id, title: str(s.title), status: str(s.status, 40) }] : []
  })
}

/**
 * Attach every waiting session, then settle what did not come back. Returns the live sessions
 * (titles for the Inbox). If any activate fails, nothing is presumed ended: stale cards stay
 * stale until the next successful sync.
 */
export async function syncOpenRequests(rpc: Rpc, requests: Pick<RequestCenter, 'resynced'>): Promise<LiveSessionInfo[]> {
  const sessions = await liveSessions(rpc)
  const waiting = sessions.filter((s) => s.status === 'waiting').slice(0, MAX_ACTIVATE)
  const results = await Promise.allSettled(waiting.map((s) => rpc.request('session.activate', { session_id: s.id, omit_messages: true }, 20_000)))
  if (results.every((r) => r.status === 'fulfilled')) requests.resynced()
  return sessions
}
