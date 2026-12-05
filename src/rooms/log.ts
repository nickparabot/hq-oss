/**
 * The room transcript at rest (HQ v2 chats spec Part B.2, B.4 HQ-RS-5; Anton RC-8 / AC-RM8).
 *
 * Pure paging/caching rules, no I/O — the store that owns the encrypted cache calls these:
 *  - one arrival-order log per room, built from `groups.log` pages;
 *  - at most `ROOM_EVENT_CAP` (200) events per room kept at rest, newest kept, older reachable
 *    with "Load earlier";
 *  - a per-room stored `seq` (the last seq shown) so a reopen pages from `since_seq`;
 *  - a "New since you were here" divider at the stored seq;
 *  - the cache is dropped when the log's `authority.epoch` / `gateway_id` changes (a recovery
 *    promotion), and reloaded from the tail — histories are never merged;
 *  - the cache expires `ROOM_CACHE_TTL_MS` (30 days) after the room was last opened.
 *
 * Home refresh never pages `groups.log` for an unopened room (a test counts the calls): only
 * `openRoom` appends pages. That rule lives in the store, not here.
 */
import type { RoomAuthority, RoomEventView } from './types'

export const ROOM_EVENT_CAP = 200
export const ROOM_CACHE_TTL_MS = 30 * 24 * 3600 * 1000

export interface RoomLogState {
  /** Arrival order, oldest first, newest last. At most ROOM_EVENT_CAP rows. */
  events: RoomEventView[]
  /** The last seq shown: page from here on reopen. */
  seq: number
  authority: RoomAuthority
  /** ms: when this room was last opened on this device (drives the 30-day TTL). */
  openedAt: number
  /** Older events exist beyond what is held (offer "Load earlier"). */
  hasMore: boolean
}

export interface RoomLogPage {
  events: RoomEventView[]
  authority: RoomAuthority
  hasMore: boolean
  latestSeq: number
}

export function emptyLog(authority: RoomAuthority, openedAt = 0): RoomLogState {
  return { events: [], seq: 0, authority, openedAt, hasMore: false }
}

/** A changed gateway id or epoch means the room was promoted/recovered: the cache is not ours. */
export function authorityChanged(state: Pick<RoomLogState, 'authority'>, next: RoomAuthority): boolean {
  if (!state.authority.gatewayId && !state.authority.epoch) return false
  return state.authority.gatewayId !== next.gatewayId || state.authority.epoch !== next.epoch
}

/** Keep the newest `cap` events (arrival order); report how many older ones were dropped. */
export function trimCap(events: readonly RoomEventView[], cap = ROOM_EVENT_CAP): { events: RoomEventView[]; dropped: number } {
  if (events.length <= cap) return { events: [...events], dropped: 0 }
  return { events: events.slice(events.length - cap), dropped: events.length - cap }
}

function dedupeBySeq(events: readonly RoomEventView[]): RoomEventView[] {
  const seen = new Set<number>()
  const out: RoomEventView[] = []
  for (const e of [...events].sort((a, b) => a.seq - b.seq)) {
    if (seen.has(e.seq)) continue
    seen.add(e.seq)
    out.push(e)
  }
  return out
}

/**
 * Append one `groups.log` page. A changed authority drops the held history first and starts from
 * the page (reload from the tail). The cap is enforced here, so nothing at rest exceeds 200.
 */
export function mergePage(state: RoomLogState, page: RoomLogPage, openedAt = state.openedAt): RoomLogState {
  const base = authorityChanged(state, page.authority) ? emptyLog(page.authority, openedAt) : state
  const merged = dedupeBySeq([...base.events, ...page.events])
  const { events } = trimCap(merged)
  const seq = Math.max(base.seq, page.latestSeq, ...events.map((e) => e.seq), 0)
  return { events, seq, authority: page.authority, openedAt, hasMore: page.hasMore || merged.length > events.length }
}

/**
 * Index at which the "New since you were here" divider belongs: the first event whose seq is
 * greater than the seq the device had shown before this open. `events.length` when nothing is new.
 */
export function dividerIndex(events: readonly RoomEventView[], storedSeq: number): number {
  const i = events.findIndex((e) => e.seq > storedSeq)
  return i < 0 ? events.length : i
}

/** True once a room has not been opened for ROOM_CACHE_TTL_MS: the cache is deleted, not shown. */
export function cacheExpired(state: Pick<RoomLogState, 'openedAt'>, now: number, ttl = ROOM_CACHE_TTL_MS): boolean {
  if (!state.openedAt) return false
  return now - state.openedAt > ttl
}
