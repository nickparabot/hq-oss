/**
 * Backend registry (D4, PRD 5.3, AC-8, AC-9): what this phone knows about each paired backend
 * beyond its record.
 *
 *  - Only the foreground backend has a socket (G6). Every active backend is also refreshed over
 *    REST on app open, when the switcher opens and on pull-to-refresh: reachability
 *    (capabilities), whether Kanban answers (AC-46: the Board tab shows only then), how many
 *    `needs_input` cards wait (the Inbox count for a background backend) and its profile names
 *    (AC-10 `profile · backend`).
 *  - Data-light (PRD 3.6): one GET /boards per backend; a board is read only if it has blocked cards.
 *  - Per backend and in memory only. Every removal path wipes that backend's entry (SR-19, SR-24).
 *
 * Pure: no React Native imports. src/backends/index.ts owns the app instance and the wipe hook.
 */
import { BackendHttpError, type DeviceClient } from './client'
import type { BackendRecord } from './store'
import { parseBoards, MAX_BOARDS } from '../board/board'
import { UNASKED_ROOMS_FLAG, parseRoomsFlag, type RoomsFlag } from '../rooms/gate'

export type Reach = 'unknown' | 'connected' | 'offline' | 'refused'

export interface BackendHealth {
  reach: Reach
  /** Epoch ms the backend last answered this phone. */
  lastSeen: number | null
  checkedAt: number | null
  /** Open needs_input cards (the Inbox count for a background backend). null = unknown. */
  waiting: number | null
  /** AC-46: true once the Kanban API answered, false on a 404 (plugin off), null = unknown. */
  kanban: boolean | null
  profiles: string[]
  /** A8: what the Ops tab can show, from capabilities. null = not known yet. */
  ops: OpsFeatures | null
}

export interface OpsFeatures {
  /** Briefs in the feed (AC-53: the Briefs section shows once there is one). */
  briefs: number
  github: boolean
  deploy: boolean
  /**
   * C-6: the connector's `features.rooms` flag from the SAME capabilities reply. The rooms gate
   * (src/rooms/gate.ts) reads it; it is parsed here because this is the one probe that fetches
   * `/capabilities` at surface entry.
   */
  rooms: RoomsFlag
}

export const EMPTY_HEALTH: BackendHealth = { reach: 'unknown', lastSeen: null, checkedAt: null, waiting: null, kanban: null, profiles: [], ops: null }

/**
 * The Ops tab's inputs from a capabilities reply. Anything malformed reads as off; the rooms flag
 * is total too — an absent or malformed `features.rooms` is `not_wired` (a backend that predates
 * rooms), never an accidental "on".
 */
export function opsFeatures(caps: unknown): OpsFeatures {
  const c = obj(caps)
  const f = obj(c.features)
  const i = obj(c.integrations)
  const n = f.briefs
  const briefs = typeof n === 'number' && Number.isInteger(n) && n > 0 ? Math.min(n, 100_000) : 0
  return { briefs, github: obj(i.github).enabled === true, deploy: obj(i.deploy).enabled === true, rooms: parseRoomsFlag(f.rooms) }
}

/**
 * A backend's rooms flag from its last probe. A backend the phone could not ask (no probe answer
 * yet) reads as a gap, never as off.
 */
export function roomsFlagOf(health: Pick<BackendHealth, 'ops'>): RoomsFlag {
  return health.ops?.rooms ?? UNASKED_ROOMS_FLAG
}

/** AC-53: the Ops tab exists while the backend has a brief or a read-only integration on. */
export function opsVisible(ops: OpsFeatures | null): boolean {
  return !!ops && (ops.briefs > 0 || ops.github || ops.deploy)
}

/**
 * AC-54 / AC-57: the Ops tab also shows while the backend's features are unknown (offline cold
 * start, nothing probed yet) if briefs are cached for it, so the cached briefs stay readable offline.
 * Once a probe answers, the live features decide.
 */
export function opsTabVisible(ops: OpsFeatures | null, hasCachedBriefs: boolean): boolean {
  return ops ? opsVisible(ops) : hasCachedBriefs
}

export type ProbeApi = Pick<DeviceClient, 'capabilities' | 'kanbanBoards' | 'kanbanBoard' | 'profileNames'>

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}
function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : []
}

/** needs_input cards across the backend's boards; reads a board only when it has blocked cards. */
export async function countWaiting(api: Pick<ProbeApi, 'kanbanBoards' | 'kanbanBoard'>): Promise<number> {
  const boards = parseBoards(await api.kanbanBoards()).slice(0, MAX_BOARDS)
  let waiting = 0
  for (const b of boards) {
    if (!b.counts.blocked) continue
    for (const col of arr(obj(await api.kanbanBoard(b.slug)).columns)) {
      if (obj(col).name !== 'blocked') continue
      for (const t of arr(obj(col).tasks)) if (obj(t).block_kind === 'needs_input') waiting += 1
    }
  }
  return waiting
}

function status(error: unknown): number {
  return error instanceof BackendHttpError ? error.status : 0
}

/**
 * One REST refresh of one backend. Never throws: what failed is folded into the result.
 * A 401 is "refused" (revoked, pending, or a wrong phone clock), not "revoked": only a close
 * 4403 on the socket proves a revoke and wipes keys (A2 N-6), so a background 401 wipes nothing.
 */
export async function probe(api: ProbeApi, prev: BackendHealth, now: number): Promise<BackendHealth> {
  const next: BackendHealth = { ...prev, checkedAt: now }
  try {
    next.ops = opsFeatures(await api.capabilities())
  } catch (error) {
    next.reach = status(error) === 401 ? 'refused' : 'offline'
    // F4 (t_71144293): a probe that never answered cannot vouch for the rooms flag. Keep the Ops
    // tab's other inputs (cached briefs stay readable offline, AC-54) but drop the flag to the gap so
    // the rooms gate fails closed instead of holding a stale `needsYou: true` through an outage.
    if (prev.ops) next.ops = { ...prev.ops, rooms: UNASKED_ROOMS_FLAG }
    return next
  }
  next.reach = 'connected'
  next.lastSeen = now
  const [waiting, profiles] = await Promise.allSettled([countWaiting(api), api.profileNames()])
  if (waiting.status === 'fulfilled') {
    next.kanban = true
    next.waiting = waiting.value
  } else if (status(waiting.reason) === 404) {
    // The Kanban plugin is off (or its API is gone): no Board tab, nothing waiting there.
    next.kanban = false
    next.waiting = 0
  }
  if (profiles.status === 'fulfilled') next.profiles = profiles.value
  return next
}

type Listener = () => void

/** In-memory, per-backend. Snapshots are immutable so React's useSyncExternalStore can read them. */
export class Registry {
  private map: ReadonlyMap<string, BackendHealth> = new Map()
  private readonly listeners = new Set<Listener>()
  private readonly inflight = new Map<string, Promise<void>>()
  /** Bumped on wipe so a probe that was in flight can't write the entry back. */
  private readonly epochs = new Map<string, number>()

  snapshot(): ReadonlyMap<string, BackendHealth> {
    return this.map
  }

  get(id: string): BackendHealth {
    return this.map.get(id) ?? EMPTY_HEALTH
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  patch(id: string, patch: Partial<BackendHealth>): void {
    const next = new Map(this.map)
    next.set(id, { ...this.get(id), ...patch })
    this.map = next
    for (const fn of this.listeners) fn()
  }

  /** Forget everything about one backend (removal, self-revoke, confirmed server revoke). */
  wipe(id: string): void {
    this.epochs.set(id, (this.epochs.get(id) ?? 0) + 1)
    this.inflight.delete(id)
    if (!this.map.has(id)) return
    const next = new Map(this.map)
    next.delete(id)
    this.map = next
    for (const fn of this.listeners) fn()
  }

  /** Refresh one backend; concurrent calls for the same backend share one probe. */
  refresh(id: string, api: ProbeApi, now: () => number = () => Date.now()): Promise<void> {
    const running = this.inflight.get(id)
    if (running) return running
    const epoch = this.epochs.get(id) ?? 0
    const p = probe(api, this.get(id), now()).then((h) => {
      if ((this.epochs.get(id) ?? 0) !== epoch) return
      this.patch(id, h)
    })
    const done = p.finally(() => {
      if (this.inflight.get(id) === done) this.inflight.delete(id)
    })
    this.inflight.set(id, done)
    return done
  }

  /** Refresh every active backend, `concurrency` at a time. Revoked and pending ones are skipped. */
  async refreshAll(records: readonly BackendRecord[], apiFor: (r: BackendRecord) => ProbeApi, concurrency = 3, now?: () => number): Promise<void> {
    const queue = records.filter((r) => r.status === 'active')
    const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
      for (let r = queue.shift(); r; r = queue.shift()) await this.refresh(r.id, apiFor(r), now)
    })
    await Promise.all(workers)
  }
}

export type DisplayState = 'connected' | 'reconnecting' | 'offline' | 'revoked'

/** The switcher's four states (AC-8), from the record, the socket (foreground) or the last probe. */
export function displayStatus(
  record: Pick<BackendRecord, 'status'>,
  health: BackendHealth,
  link: string | null,
  now: number
): { state: DisplayState; text: string } {
  if (record.status === 'revoked') return { state: 'revoked', text: 'Removed this phone' }
  if (record.status === 'pending') return { state: 'offline', text: 'Waiting for the backend to confirm' }
  const seen = health.lastSeen ? `last seen ${ago(health.lastSeen, now)}` : 'not reached yet'
  if (link === 'revoked') return { state: 'revoked', text: 'Removed this phone' }
  if (link === 'unauthorized' || (!link && health.reach === 'refused')) return { state: 'revoked', text: 'Refused this phone' }
  if (link === 'open') return { state: 'connected', text: 'Connected' }
  if (link === 'connecting' || link === 'reconnecting') return { state: 'reconnecting', text: 'Reconnecting…' }
  if (link === 'offline') return { state: 'offline', text: `Offline, ${seen}` }
  if (health.reach === 'connected') return { state: 'connected', text: `Online, checked ${ago(health.checkedAt ?? now, now)}` }
  if (health.reach === 'offline') return { state: 'offline', text: `Offline, ${seen}` }
  return { state: 'reconnecting', text: 'Checking…' }
}

export function ago(at: number, now: number): string {
  const d = Math.max(0, now - at) / 1000
  if (d < 60) return 'just now'
  if (d < 3600) return `${Math.floor(d / 60)} min ago`
  if (d < 86400) return `${Math.floor(d / 3600)} h ago`
  return `${Math.floor(d / 86400)} d ago`
}
