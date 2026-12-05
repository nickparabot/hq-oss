/**
 * App wiring for chat (React Native only; logic lives in the pure modules beside this file).
 *
 *  - One BackendConnection for the foreground backend (AC-9). Switching backend closes the old
 *    socket, unless a turn is still streaming there: then it stays open until the turn ends, as
 *    the second of at most 2 sockets (src/chat/pool.ts, A7).
 *  - AppState (src/chat/lifecycle.ts, R-BG-1): leaving the app starts the grace from Settings
 *    (default 2 minutes); when it runs out the foreground is suspended and the second dropped
 *    (no background socket beyond the grace, G6/AC-80). Coming back inside it keeps the same
 *    socket (probed, then a catch-up); after a suspend it redials at once and the vendored
 *    client replays what was missed (AC-58). Either way the open requests are re-synced.
 *  - ChatSession objects are cached per (backend, stored id) so leaving a chat and coming back
 *    keeps the queue and the scroll window.
 */
import { useEffect, useState, useSyncExternalStore } from 'react'
import { AppState, type AppStateStatus } from 'react-native'
import { clientFor, drafts, markRevoked, onBackendRemoved } from '../backends'
import { DeviceClient } from '../backends/client'
import type { BackendRecord } from '../backends/store'
import { createGatewayClient } from '../hermes'
import { recordLinkClose } from '../diagnostics'
import { createLogger } from '../log'
import { BackendConnection, type LinkStatus, type RawSocket } from './connection'
import { backgroundGraceSetting } from './grace-setting'
import { BackgroundGrace, type AppStatus } from './lifecycle'
import { SocketPool, type PoolEntry } from './pool'
import { RequestCenter, answerVia, type HeldRequest } from './requests'
import { ChatSession, offlineItems, type ChatTransport, type ChatView, type TranscriptCache } from './session'
import { boundedTranscriptCache } from './transcript-cache'
import { contentCache } from '../storage/content'
import { chatMarks } from '../home/chat-marks'
import { metrics } from '../metrics'
import { syncOpenRequests, type LiveSessionInfo } from '../decisions/sync'
import { PROJECT_ID, projectsStore } from '../projects'
import type { ProjectStart } from '../projects/folders'

const log = createLogger('chat')

// Drafts live with the backend records so every removal path wipes them (Security A3 B-3).
export { drafts }

export interface Live extends PoolEntry {
  backendId: string
  conn: BackendConnection
  requests: RequestCenter
  transport: ChatTransport
  sessions: Map<string, ChatSession>
  unsubs: (() => void)[]
  /** Live sessions from the last sync (titles for the Inbox), keyed by live session id. */
  liveSessions: Map<string, LiveSessionInfo>
  /** Re-attach waiting sessions now (Inbox pull-to-refresh, focus, every gateway.ready). */
  sync: () => Promise<void>
  syncListeners: Set<() => void>
  /** approval.received already sent for these request ids. */
  acked: Set<string>
}

const pool = new SocketPool<Live>()
const lifecycle = new BackgroundGrace(
  {
    graceMs: () => backgroundGraceSetting.value,
    suspend: () => {
      pool.foreground()?.conn.suspend()
      // G6: nothing past the grace, not even a socket finishing a turn (push covers it).
      pool.dropSecond()
    },
    resume: () => pool.foreground()?.conn.resume()
  },
  AppState.currentState as AppStatus | null
)
void backgroundGraceSetting.load()

AppState.addEventListener('change', (next: AppStateStatus) => lifecycle.change(next as AppStatus))

/** The open links (foreground first), for tests and the QA probe. */
export function openLinks(): Live[] {
  return pool.all()
}

function createSocket(url: string, protocols: string[]): RawSocket {
  return new WebSocket(url, protocols) as unknown as RawSocket
}

function open(record: BackendRecord): Live {
  const client = clientFor(record)
  const conn = new BackendConnection({
    client,
    createSocket,
    createGateway: createGatewayClient,
    wsProtocols: DeviceClient.wsProtocols,
    // A6.1 item 4: every close, ours (with the reason we sent) or theirs, for Push diagnostics.
    onClosed: (info) => recordLinkClose(record.id, info, AppState.currentState)
  })
  // Answers go through request.answer: it says whether the backend still waited (AC-27).
  const requests = new RequestCenter({
    deliver: answerVia((method, params, timeoutMs) => conn.request<{ status?: unknown }>(method, params, timeoutMs))
  })
  const transport: ChatTransport = {
    request: (method, params, timeoutMs) => conn.request(method, params, timeoutMs),
    onAny: (handler) => conn.onAny(handler),
    onReady: (handler) => conn.onReady(handler),
    onResumed: (handler) => conn.onResumed(handler),
    sessionReplayBarrier: (sid) => conn.gateway.sessionReplayBarrier(sid)
  }
  const unsubs = [
    conn.onRequest(requests.handle),
    conn.on('request.cancel', (e) => {
      const payload = (e.payload ?? {}) as { id?: unknown; reason?: unknown }
      if (typeof payload.id === 'string') requests.cancelled(payload.id, typeof payload.reason === 'string' ? payload.reason : undefined)
    }),
    // Reconnect and cold start: re-attach every session that waits on a human so its open
    // requests replay here (feasibility A4), then settle the cards that did not come back.
    conn.onReady(() => void l.sync()),
    // Back inside the grace on the same socket: the cards may have changed while JS was frozen.
    conn.onResumed(() => void l.sync()),
    conn.onStatus((s) => {
      // M-8 (local dogfood metric): socket start → gateway.ready.
      if (s.state === 'open' && typeof s.readyMs === 'number') void metrics.reconnect(s.readyMs)
      if (s.state !== 'open') requests.clear()
      if (s.state === 'unauthorized' || s.state === 'revoked') log.warn('backend refused this phone', { state: s.state })
      // 4403 = the backend confirmed the revoke: wipe keys and drafts now, keep the record as
      // revoked (A2 N-6 parity, Security A3 N-2). Deferred: not from inside the status callback.
      if (s.state === 'revoked') {
        setTimeout(() => {
          markRevoked(record).catch(() => log.warn('revoke wipe failed'))
        }, 0)
      }
    })
  ]
  const l: Live = {
    backendId: record.id,
    conn,
    requests,
    transport,
    sessions: new Map(),
    unsubs,
    liveSessions: new Map(),
    syncListeners: new Set(),
    acked: new Set(),
    streaming: () => [...l.sessions.values()].some((x) => x.current.transcript.running),
    watch: (fn) => {
      const offs = [...l.sessions.values()].map((x) => x.subscribe(fn))
      offs.push(conn.onStatus(fn))
      return () => offs.forEach((off) => off())
    },
    dispose: () => {
      for (const x of l.sessions.values()) x.dispose()
      for (const u of l.unsubs) u()
      conn.dispose()
    },
    sync: async () => {
      if (!conn.isOpen) return
      try {
        const list = await syncOpenRequests({ request: (m, p, t) => conn.request(m, p, t) }, requests)
        l.liveSessions = new Map(list.map((s) => [s.id, s]))
        for (const fn of l.syncListeners) fn()
      } catch {
        log.warn('open request sync failed')
      }
    }
  }
  if (lifecycle.foreground) conn.start()
  return l
}

/** Tell the backend an approval card is on screen (its timeout clock starts). Best effort, once. */
export function acknowledgeShown(l: Live, r: HeldRequest): void {
  if (r.kind !== 'approval' || !r.approval?.queueId || l.acked.has(r.id)) return
  l.acked.add(r.id)
  l.conn.request('approval.received', { session_id: r.sessionId, request_id: r.approval.queueId }, 15_000).catch(() => undefined)
}

/** The current foreground link, if any (the Inbox reads it without opening one). */
export function currentLive(): Live | null {
  return pool.foreground()
}

/**
 * The foreground backend's live link. Opens it on first use. The previous foreground closes, or
 * stays open as the draining second socket while a turn streams there (AC-9, cap 2).
 */
export function liveFor(record: BackendRecord): Live {
  const l = pool.acquire(record.id, () => open(record))
  if (lifecycle.foreground) l.conn.start()
  return l
}

// Forgetting a backend (any path) closes that backend's socket, and only that one.
onBackendRemoved((backendId) => closeLive(backendId))

/** Close one backend's socket (foreground or draining), or every socket with no id. */
export function closeLive(backendId?: string): void {
  pool.close(backendId)
}

/** AC-57: this backend's offline transcripts, in the encrypted content cache (bounded, N-4). */
export function transcriptCacheFor(backendId: string): TranscriptCache {
  return boundedTranscriptCache(contentCache, backendId, offlineItems)
}

/**
 * Get or create the ChatSession for a stored id (or a new chat when storedId is null). D9: a new
 * chat started inside a project (`projectId`, AC-P17) is its own session, filed in that project
 * as soon as session.create returns its stored id and before the first prompt.
 */
export function chatFor(
  record: BackendRecord,
  profile: string,
  storedId: string | null,
  onCreated?: (storedId: string) => void,
  projectId?: string,
  startIn?: ProjectStart | null
): ChatSession {
  const l = liveFor(record)
  const inProject = !storedId && projectId && PROJECT_ID.test(projectId) ? projectId : ''
  // D9b (HQ-RS-9): a start plan only applies to the project it was checked for.
  const plan = inProject && startIn && (!startIn.project || startIn.project.id === inProject) ? startIn : null
  const key = storedId ? `s:${storedId}` : inProject ? `new:${profile}:${inProject}` : `new:${profile}`
  const existing = l.sessions.get(key)
  if (existing && plan && !existing.current.liveId) {
    // A fresh folder check replaces a not-yet-created chat built from an older one.
    existing.dispose()
    l.sessions.delete(key)
  } else if (existing) return existing
  const session = new ChatSession(l.transport, {
    profile,
    storedId,
    cache: transcriptCacheFor(record.id),
    // D8 (C-10): replying in an existing Automation moves it to Conversations on this phone. A chat
    // this phone created (no stored id at open) is an `hq` Conversation already.
    onUserSent: storedId ? (stored) => void chatMarks.noteUserSent(record.id, stored).catch(() => undefined) : undefined,
    afterCreate: inProject ? (stored) => projectsStore.fileNewChat(record, inProject, profile, stored) : undefined,
    startIn: plan,
    onCreated: (stored) => {
      l.sessions.delete(key)
      l.sessions.set(`s:${stored}`, session)
      onCreated?.(stored)
    }
  })
  l.sessions.set(key, session)
  if (storedId) {
    // Resume once the socket is ready (now, or on the next gateway.ready).
    if (l.conn.isOpen) void session.open()
    else {
      // AC-57: the offline copy shows until the socket is back, then resume replaces it.
      void session.showCached()
      const off = l.conn.onReady(() => {
        off()
        void session.open()
      })
    }
  }
  return session
}

export function useLinkStatus(conn: BackendConnection | null): LinkStatus {
  const [status, setStatus] = useState<LinkStatus>(conn?.current ?? { state: 'idle', detail: '', attempt: 0 })
  useEffect(() => (conn ? conn.onStatus(setStatus) : undefined), [conn])
  return status
}

export function useChatView(session: ChatSession): ChatView {
  return useSyncExternalStore(
    (fn) => session.subscribe(fn),
    () => session.current
  )
}

export function useHeldRequests(requests: RequestCenter, sessionId: string | null) {
  const all = useSyncExternalStore(
    (fn) => requests.subscribe(fn),
    () => requests.all()
  )
  return sessionId ? all.filter((r) => r.sessionId === sessionId) : []
}
