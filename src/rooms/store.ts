/**
 * The rooms store: one per-backend room surface shared by Home and the room screen (HQ v2 chats
 * spec Part B.2; card t_ef78bdaf). Follows the ProjectsStore shape (src/projects/store.ts).
 *
 * What it owns:
 *  - the capability gate: nothing is listed until `groups.capabilities` answers `driver: true` and
 *    the read methods are advertised (gate.ts) AND the connector's `features.rooms` flag says
 *    `needs_you` for that backend (C-6). The flag is read through an injected accessor at load, so
 *    the kill switch reaches the screen it is for; no disabled or empty Rooms entry before both
 *    pass. A flag that is off or unreadable fails CLOSED and the reason is kept for the row.
 *  - `groups.list` for Home, cached per backend (offline = cached list marked stale).
 *  - `groups.log` **only when a room is opened**: Home refresh never pages a room's log (AC-RM8,
 *    a test counts the calls). Opening merges pages from the stored `seq`, caps at 200 events,
 *    drops the cache on an authority change, and stamps `openedAt` for the 30-day TTL.
 *  - Needs-you items (R-3) and the room row's amber waiting count.
 *  - Pending-approval data in memory only (approve.ts): the cache never receives a `request_id`,
 *    `session_id` or command (RC-8).
 *
 * The encrypted content cache (`contentCache`) is injected, as is the RPC factory and the clock, so
 * every rule is unit-tested with a memory cache (store.test.ts).
 */
import { useSyncExternalStore } from 'react'

import type { BackendRecord } from '../backends/store'
import { PendingApprovalMemory, roomApprovals } from './approve'
import { RoomRpc, listRooms, roomCapabilities, roomLog, roomState } from './api'
import type { RoomsCapability, RoomsFlag } from './gate'
import { roomsAvailable } from './gate'
import { ROOM_CACHE_TTL_MS, authorityChanged, cacheExpired, emptyLog, mergePage, type RoomLogPage, type RoomLogState } from './log'
import { roomMentionsOf, roomNeedsItems, roomWaitingCount, type RoomNeedsItem, type RoomMention } from './model'
import type { PendingRoomAction, RoomDriverStatusView, RoomEventView, RoomSummary } from './types'
import { parseRoomList } from './types'

export interface RoomsCache {
  get<T>(backendId: string, name: string): Promise<T | null>
  set(backendId: string, name: string, value: unknown): Promise<void>
  remove(backendId: string, name: string): Promise<void>
}

export interface RoomsDeps {
  rpc: (record: BackendRecord) => RoomRpc
  cache: RoomsCache
  /**
   * The connector's `features.rooms` flag for this backend, at surface entry. Injected (never the
   * registry singleton) so the gate is unit-tested; the app wires it to the registry's probe.
   */
  flag: (record: BackendRecord) => RoomsFlag
  now?: () => number
}

export type RoomsStatus = 'idle' | 'loading' | 'ready' | 'unsupported' | 'error'

export interface RoomsState {
  status: RoomsStatus
  capability: RoomsCapability | null
  /**
   * The connector's flag this gate ran on, kept so the row can say why rooms are hidden (C-6:
   * "no rooms yet" vs "rooms are off here"). Fail-closed: an unreadable flag leaves rooms hidden
   * with `status: 'unsupported'`.
   */
  flag: RoomsFlag
  rooms: RoomSummary[]
  /** ms: when the shown list was loaded, while showing the cached copy (offline, AC-57). */
  staleAt: number | null
  error: string
  needs: RoomNeedsItem[]
}

export interface RoomOpenState {
  status: 'idle' | 'loading' | 'ready' | 'error'
  log: RoomLogState | null
  staleAt: number | null
  error: string
  /** Pending approvals for this room (ids only; content stays in PendingApprovalMemory). */
  approvals: PendingRoomAction[]
  /** `groups.state.driver_status`, for the composer (running/working) and the Retry card. */
  driverStatus: RoomDriverStatusView | null
  /** The `seq` this device had shown before this open: the "New since you were here" divider. */
  openedFrom: number
}

const INDEX = 'rooms.index'
/** Before the first load nothing is known: an absent flag reads as a backend without rooms. */
const EMPTY_FLAG: RoomsFlag = { needsYou: false, reason: 'not_wired' }
const EMPTY: RoomsState = { status: 'idle', capability: null, flag: EMPTY_FLAG, rooms: [], staleAt: null, error: '', needs: [] }
const EMPTY_OPEN: RoomOpenState = { status: 'idle', log: null, staleAt: null, error: '', approvals: [], driverStatus: null, openedFrom: 0 }

/** Cache names allow only `[a-z0-9._-]` (vault.ts NAME); room ids are sanitised into that space. */
export function logName(roomId: string): string {
  return `rooms.log.${roomId.toLowerCase().replace(/[^a-z0-9._-]/g, '_').slice(0, 80)}`
}

function codeOf(e: unknown): string {
  if (e && typeof e === 'object' && 'code' in e && typeof (e as { code?: unknown }).code === 'string') return (e as { code: string }).code
  return 'network'
}

export class RoomsStore {
  private deps: RoomsDeps | null = null
  private states = new Map<string, RoomsState>()
  private open = new Map<string, RoomOpenState>()
  private listeners = new Set<() => void>()
  private loading = new Map<string, Promise<void>>()
  /** Pending-approval data: memory only, cleared on leave/restart (RC-8). */
  private approvals = new PendingApprovalMemory()

  configure(deps: RoomsDeps): void {
    this.deps = deps
  }

  private d(): RoomsDeps {
    if (!this.deps) throw new Error('rooms store not configured')
    return this.deps
  }

  private now(): number {
    return this.deps?.now?.() ?? Date.now()
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  get(backendId: string): RoomsState {
    return this.states.get(backendId) ?? EMPTY
  }

  openState(backendId: string, roomId: string): RoomOpenState {
    return this.open.get(`${backendId}\u0000${roomId}`) ?? EMPTY_OPEN
  }

  private put(backendId: string, patch: Partial<RoomsState>): void {
    this.states.set(backendId, { ...this.get(backendId), ...patch })
    for (const fn of [...this.listeners]) fn()
  }

  private putOpen(backendId: string, roomId: string, patch: Partial<RoomOpenState>): void {
    this.open.set(`${backendId}\u0000${roomId}`, { ...this.openState(backendId, roomId), ...patch })
    for (const fn of [...this.listeners]) fn()
  }

  forget(backendId: string): void {
    this.states.delete(backendId)
    for (const k of [...this.open.keys()]) if (k.startsWith(`${backendId}\u0000`)) this.open.delete(k)
    this.approvals.clear()
    for (const fn of [...this.listeners]) fn()
  }

  // ------------------------------------------------------------------ Home list (AC-RM1)

  load(record: BackendRecord): Promise<void> {
    const running = this.loading.get(record.id)
    if (running) return running
    const p = this.doLoad(record).finally(() => this.loading.delete(record.id))
    this.loading.set(record.id, p)
    return p
  }

  private async doLoad(record: BackendRecord): Promise<void> {
    const { cache } = this.d()
    // F1 (t_71144293): the flag is read BEFORE the cache is touched. A cached list may only ever be
    // shown while the conjunction still passes, so a kill switch closes the surface even when the
    // capabilities probe never answers (offline, dashboard down) — the restore below and the catch
    // at the end of this method must not be able to bring a gated-off surface back.
    if (!this.d().flag(record).needsYou) {
      const held = this.get(record.id)
      // The cached list is read only to know what to delete: it is never restored on this path.
      const cached = await cache.get<{ rooms: unknown; at: number }>(record.id, INDEX).catch(() => null)
      const listed = cached ? this.roomsFromRaw(cached.rooms) : []
      await this.dropSurfaceCaches(record.id, [...held.rooms, ...listed])
      let capability = held.capability
      try {
        capability = await roomCapabilities(this.d().rpc(record), record.profile)
      } catch {
        // The flag is the reason rooms are hidden; a probe that never answers does not reopen them.
      }
      const flag = this.d().flag(record)
      if (!flag.needsYou) {
        this.put(record.id, { status: 'unsupported', capability, flag, rooms: [], staleAt: null, error: '', needs: [] })
        return
      }
    }
    if (!this.get(record.id).rooms.length) {
      const cached = await cache.get<{ rooms: unknown; at: number }>(record.id, INDEX).catch(() => null)
      if (cached) {
        const rooms = this.roomsFromRaw(cached.rooms)
        if (rooms.length && !this.get(record.id).rooms.length) this.put(record.id, { rooms, staleAt: cached.at })
      }
    }
    const cur = this.get(record.id)
    if (cur.status !== 'ready' && cur.rooms.length) this.put(record.id, { status: 'ready' })
    else if (cur.status === 'idle') this.put(record.id, { status: 'loading' })
    try {
      const rpc = this.d().rpc(record)
      const cap = await roomCapabilities(rpc, record.profile)
      // The flag is read here, at surface entry, so a kill switch set on the backend takes effect on
      // the next load; both the gateway's capability and the connector's flag must pass.
      const flag = this.d().flag(record)
      if (!roomsAvailable(cap, flag)) {
        // The gate failed: no room surface at all, and any cached rows are dropped. The flag is kept
        // so the row can say why (an off backend vs one that has not been updated for rooms).
        await this.dropSurfaceCaches(record.id, cur.rooms)
        this.put(record.id, { status: 'unsupported', capability: cap, flag, rooms: [], staleAt: null, error: '', needs: [] })
        return
      }
      const { rooms } = await listRooms(rpc, record.profile)
      await this.reconcile(record.id, rooms)
      const at = this.now()
      this.put(record.id, { status: 'ready', capability: cap, flag, rooms, staleAt: null, error: '' })
      await cache.set(record.id, INDEX, { rooms, at }).catch(() => undefined)
      await this.pruneCache(record.id, rooms)
      this.refreshNeeds(record.id)
    } catch (e) {
      const has = this.get(record.id).rooms.length > 0
      this.put(record.id, { status: has ? 'ready' : 'error', staleAt: has ? (this.get(record.id).staleAt ?? this.now()) : null, error: codeOf(e) })
    }
  }

  private roomsFromRaw(raw: unknown): RoomSummary[] {
    if (Array.isArray(raw)) return parseRoomList({ rooms: raw }).rooms
    const r = (raw ?? {}) as { rooms?: unknown }
    return Array.isArray(r.rooms) ? parseRoomList({ rooms: r.rooms }).rooms : []
  }

  /** A room gone from `groups.list` (tombstone or silent disappearance) loses its row and cache. */
  private async reconcile(backendId: string, rooms: readonly RoomSummary[]): Promise<void> {
    const present = new Set(rooms.map((r) => r.roomId))
    for (const room of this.get(backendId).rooms) {
      if (!present.has(room.roomId)) await this.wipeRoom(backendId, room.roomId)
    }
  }

  private async wipeRoom(backendId: string, roomId: string): Promise<void> {
    await this.d().cache.remove(backendId, logName(roomId)).catch(() => undefined)
    this.open.delete(`${backendId}\u0000${roomId}`)
    this.approvals.forgetRoom(roomId)
  }

  private async dropAllCaches(backendId: string, rooms: readonly RoomSummary[]): Promise<void> {
    for (const r of rooms) await this.wipeRoom(backendId, r.roomId)
  }

  /**
   * Drop everything a gated-off surface could be rebuilt from: the per-room logs AND the list index.
   * F1b (t_71144293): `dropAllCaches` alone leaves `rooms.index` on disk, so the next offline load
   * would restore a surface the flag forbids.
   */
  private async dropSurfaceCaches(backendId: string, rooms: readonly RoomSummary[]): Promise<void> {
    await this.dropAllCaches(backendId, rooms)
    await this.d().cache.remove(backendId, INDEX).catch(() => undefined)
  }

  /** Delete a room's cache once it has not been opened for ROOM_CACHE_TTL_MS (30 days). */
  async pruneCache(backendId: string, rooms: readonly RoomSummary[]): Promise<void> {
    const now = this.now()
    for (const r of rooms) {
      const cached = await this.d().cache.get<RoomLogState>(backendId, logName(r.roomId)).catch(() => null)
      if (cached && cacheExpired(cached, now, ROOM_CACHE_TTL_MS)) await this.wipeRoom(backendId, r.roomId)
    }
  }

  // ------------------------------------------------------------------ open a room (AC-RM2)

  /**
   * Open a room: show the cached log first (stale), then page `groups.log` from the stored `seq`
   * until `has_more` is false. This is the ONLY path that calls `groups.log`; Home never does.
   */
  async openRoom(record: BackendRecord, roomId: string): Promise<void> {
    const { cache } = this.d()
    const now = this.now()
    // F2 (t_71144293): opening a room is a gate arm of its own. The screen may fire `load` without
    // awaiting it, so the refusal lives here: no `groups.state`/`groups.log` while the store's
    // surface is gated off or the connector's flag is off for this backend.
    if (this.get(record.id).status === 'unsupported') return
    if (!this.d().flag(record).needsYou) return
    if (this.openState(record.id, roomId).status === 'loading') return
    this.putOpen(record.id, roomId, { status: 'loading' })
    const cached = await cache.get<RoomLogState>(record.id, logName(roomId)).catch(() => null)
    if (cached && !cacheExpired(cached, now)) {
      this.putOpen(record.id, roomId, { log: cached, staleAt: cached.openedAt, openedFrom: cached.seq })
    } else if (cached) {
      await cache.remove(record.id, logName(roomId)).catch(() => undefined)
    }
    try {
      const rpc = this.d().rpc(record)
      // Pull state once for the roster + pending approvals (memory-only).
      const state = await roomState(rpc, record.profile, roomId)
      if (state.driverStatus) this.approvals.putAll(roomId, roomApprovals(state.driverStatus))
      const approvals = state.driverStatus ? roomApprovals(state.driverStatus) : []
      let log = this.openState(record.id, roomId).log ?? emptyLog({ gatewayId: '', epoch: 0 }, now)
      let since = log.seq
      for (let page = 0; page < 50; page += 1) {
        const view = await roomLog(rpc, record.profile, roomId, since, 100)
        const merged: RoomLogPage = { events: view.events, authority: view.authority, hasMore: view.hasMore, latestSeq: view.latestSeq }
        // An authority change drops the held history and reloads from the tail (never merged).
        if (authorityChanged(log, view.authority)) log = emptyLog(view.authority, now)
        log = mergePage(log, merged, now)
        since = log.seq
        if (!view.hasMore) break
      }
      this.putOpen(record.id, roomId, { status: 'ready', log, staleAt: null, error: '', approvals, driverStatus: state.driverStatus })
      await cache.set(record.id, logName(roomId), log).catch(() => undefined)
      this.refreshNeeds(record.id)
    } catch (e) {
      const has = !!this.openState(record.id, roomId).log
      this.putOpen(record.id, roomId, { status: has ? 'ready' : 'error', staleAt: has ? (this.openState(record.id, roomId).staleAt ?? now) : null, error: codeOf(e) })
    }
  }

  /** Leaving a room drops its approval data from memory (RC-8). */
  closeRoom(backendId: string, roomId: string): void {
    this.approvals.forgetRoom(roomId)
    this.putOpen(backendId, roomId, { approvals: [] })
  }

  // ------------------------------------------------------------------ Needs you (R-3)

  /** Recompute Needs-you items from the held rooms + their open logs. */
  private refreshNeeds(backendId: string): void {
    const rooms = this.get(backendId).rooms
    const rosterOf = (roomId: string) => rooms.find((r) => r.roomId === roomId)?.members ?? []
    const mentions: RoomMention[] = []
    const approvals: PendingRoomAction[] = []
    const clarifies: PendingRoomAction[] = []
    for (const room of rooms) {
      const log = this.open.get(`${backendId}\u0000${room.roomId}`)?.log
      if (log) mentions.push(...roomMentionsOf(log.events as readonly RoomEventView[], room.members, (id) => room.members.find((m) => m.memberId === id)?.displayName ?? ''))
      const st = this.open.get(`${backendId}\u0000${room.roomId}`)
      for (const a of st?.approvals ?? []) approvals.push(a)
    }
    const needs = roomNeedsItems({ rooms, rosterOf, mentions, clarifies, approvals })
    this.put(backendId, { needs })
  }

  waiting(backendId: string, roomId: string): number {
    return roomWaitingCount(this.get(backendId).needs, roomId)
  }
}

export const roomsStore = new RoomsStore()

export function useRoomsState(backendId: string): RoomsState {
  return useSyncExternalStore(roomsStore.subscribe, () => roomsStore.get(backendId))
}

export function useRoomOpenState(backendId: string, roomId: string): RoomOpenState {
  return useSyncExternalStore(roomsStore.subscribe, () => roomsStore.openState(backendId, roomId))
}
