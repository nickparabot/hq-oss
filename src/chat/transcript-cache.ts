/**
 * Offline transcripts (AC-57) on the encrypted content cache, bounded (Anton A8 N-4).
 *
 *  - Per backend, at most MAX_SESSIONS (20) transcripts are kept, and none older than MAX_AGE_MS
 *    (14 days since it was last saved). Whichever bound bites first wins.
 *  - A per-backend index (`chat.index`, also encrypted) names every cached transcript with its
 *    save time, so pruning never needs to list files. Each save updates the index and removes
 *    what fell outside the bounds; a load of an expired copy removes it and returns nothing.
 *  - Index updates are serialised per backend, so two sessions saving at once can't drop each
 *    other's entry.
 *
 * Pure: the cache and the clock are injected; src/chat/runtime.ts wires the app's contentCache.
 */
import type { TranscriptCache } from './session'
import type { TranscriptItem } from './transcript'

export const MAX_SESSIONS = 20
export const MAX_AGE_MS = 14 * 86_400_000
export const INDEX_NAME = 'chat.index'

export interface TranscriptStore {
  get<T>(backendId: string, name: string): Promise<T | null>
  set(backendId: string, name: string, value: unknown): Promise<void>
  remove(backendId: string, name: string): Promise<void>
}

interface IndexEntry {
  name: string
  at: number
}

const ENTRY = /^chat\.[0-9a-f]{8}\.[0-9]{1,6}$/

/** FNV-1a, so any session id maps onto a cache entry name; the id is stored inside and checked. */
export function entryName(sessionId: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < sessionId.length; i += 1) h = Math.imul(h ^ sessionId.charCodeAt(i), 0x01000193) >>> 0
  return `chat.${h.toString(16).padStart(8, '0')}.${sessionId.length}`
}

function parseIndex(raw: unknown): IndexEntry[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: IndexEntry[] = []
  for (const e of raw) {
    const r = e as { name?: unknown; at?: unknown } | null
    if (!r || typeof r.name !== 'string' || !ENTRY.test(r.name) || typeof r.at !== 'number' || !Number.isFinite(r.at)) continue
    if (seen.has(r.name)) continue
    seen.add(r.name)
    out.push({ name: r.name, at: r.at })
  }
  return out
}

/** Split an index into what stays (newest first, within both bounds) and what goes. */
export function applyBounds(entries: readonly IndexEntry[], now: number): { keep: IndexEntry[]; drop: IndexEntry[] } {
  const sorted = [...entries].sort((a, b) => b.at - a.at)
  const keep: IndexEntry[] = []
  const drop: IndexEntry[] = []
  for (const e of sorted) (keep.length < MAX_SESSIONS && now - e.at < MAX_AGE_MS ? keep : drop).push(e)
  return { keep, drop }
}

export type OfflineFilter = (items: TranscriptItem[]) => TranscriptItem[]

export function boundedTranscriptCache(
  store: TranscriptStore,
  backendId: string,
  offline: OfflineFilter,
  now: () => number = () => Date.now()
): TranscriptCache {
  return {
    async load(sessionId) {
      const name = entryName(sessionId)
      const c = await store.get<{ id?: unknown; at?: unknown; items?: unknown }>(backendId, name)
      if (!c || c.id !== sessionId || typeof c.at !== 'number' || !Array.isArray(c.items)) return null
      if (now() - c.at >= MAX_AGE_MS) {
        await updateIndex(store, backendId, now(), (list) => list.filter((e) => e.name !== name))
        await store.remove(backendId, name).catch(() => undefined)
        return null
      }
      return { at: c.at, items: offline(c.items as TranscriptItem[]) }
    },
    async save(sessionId, items) {
      const name = entryName(sessionId)
      const at = now()
      await store.set(backendId, name, { id: sessionId, at, items: offline(items) })
      await updateIndex(store, backendId, at, (list) => [{ name, at }, ...list.filter((e) => e.name !== name)])
    }
  }
}

const chains = new Map<string, Promise<unknown>>()

/** Read-modify-write of one backend's index, serialised; removes every entry that falls out. */
function updateIndex(store: TranscriptStore, backendId: string, now: number, change: (list: IndexEntry[]) => IndexEntry[]): Promise<void> {
  const prev = chains.get(backendId) ?? Promise.resolve()
  const run = prev.then(async () => {
    const current = parseIndex(await store.get<unknown>(backendId, INDEX_NAME).catch(() => null))
    const { keep, drop } = applyBounds(change(current), now)
    await store.set(backendId, INDEX_NAME, keep)
    for (const e of drop) await store.remove(backendId, e.name).catch(() => undefined)
  })
  const settled = run.catch(() => undefined)
  chains.set(backendId, settled)
  void settled.then(() => {
    if (chains.get(backendId) === settled) chains.delete(backendId)
  })
  return settled
}
