/**
 * A small persisted ring of diagnostic records (A6.1, More → Notifications → Push diagnostics).
 *
 *  - Newest last, at most `max` entries and at most `maxBytes` of JSON (expo-secure-store values
 *    should stay under 2048 bytes), oldest dropped first.
 *  - Writes are serialised: the push task and the app can append in the same JS runtime, and two
 *    pushes can land together.
 *  - Entries hold ids, codes and verdicts only. Callers never pass content, tokens or URLs.
 *  - Never throws on read; a corrupt value reads as empty.
 *
 * Pure: the key-value store is injected (expo-secure-store in the app, a Map in tests). Works
 * from the headless push task, which has no UI and no activity.
 */
import type { KeyValueStore } from '../backends/store'

export interface RingOptions<T> {
  max: number
  maxBytes: number
  /** Validate one stored entry; null drops it. */
  parse: (raw: unknown) => T | null
}

export class Ring<T> {
  private readonly kv: KeyValueStore
  private readonly key: string
  private readonly opts: RingOptions<T>
  private queue: Promise<unknown> = Promise.resolve()

  constructor(kv: KeyValueStore, key: string, opts: RingOptions<T>) {
    this.kv = kv
    this.key = key
    this.opts = opts
  }

  private async load(): Promise<T[]> {
    try {
      const raw = JSON.parse((await this.kv.getItemAsync(this.key)) ?? '[]') as unknown
      if (!Array.isArray(raw)) return []
      return raw.map((r) => this.opts.parse(r)).filter((r): r is T => r !== null)
    } catch {
      return []
    }
  }

  async read(): Promise<T[]> {
    await this.queue.catch(() => undefined)
    return this.load()
  }

  /** Append one entry; returns the ring as stored. */
  add(entry: T): Promise<T[]> {
    const run = this.queue.catch(() => undefined).then(async () => {
      let list = [...(await this.load()), entry].slice(-this.opts.max)
      let text = JSON.stringify(list)
      while (list.length > 1 && text.length > this.opts.maxBytes) {
        list = list.slice(1)
        text = JSON.stringify(list)
      }
      await this.kv.setItemAsync(this.key, text)
      return list
    })
    this.queue = run
    return run
  }

  clear(): Promise<void> {
    const run = this.queue.catch(() => undefined).then(() => this.kv.deleteItemAsync(this.key))
    this.queue = run
    return run
  }
}

// ------------------------------------------------------------------ the two rings

export const RECEIPTS_KEY = 'hq.diag.push.v1'
export const LINKS_KEY = 'hq.diag.links.v1'
export const MAX_RECEIPTS = 20
export const MAX_LINKS = 20
/** expo-secure-store's documented per-value size. */
export const MAX_RING_BYTES = 2000

/**
 * Where a data message was handled: `task` = the expo-task-manager task (background, closed app
 * and, on Android, also the foreground), `fg` = the foreground listener, `local` = the "Show a
 * local test notification" button.
 */
export type ReceiptPath = 'task' | 'fg' | 'local'

/**
 * One push as this phone saw it. Short keys keep 20 of them under 2 KB.
 *  t: received at (epoch ms) · w: path · e: event id hint (first 12 chars) · p: priority bit
 *  f: the /events fetch (`ok`, an HTTP status, `timeout`, an error class, `-` = not tried)
 *  v: the pipeline verdict (posted, posted_fallback, skipped_<reason>, resolved, gone, ...)
 *  x: an exception class, if handling threw · k: the data keys when the payload was refused
 * x and k are left out when empty (20 entries must fit the 2 KB value).
 */
export interface Receipt {
  t: number
  w: ReceiptPath
  e: string
  p: 0 | 1 | null
  f: string
  v: string
  x?: string
  k?: string
}

const SHORT = /^[A-Za-z0-9_.,:-]{0,64}$/

function str(v: unknown, max: number): string | null {
  return typeof v === 'string' && v.length <= max && SHORT.test(v) ? v : null
}

export function parseReceipt(raw: unknown): Receipt | null {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null
  if (!r || typeof r.t !== 'number' || !Number.isFinite(r.t)) return null
  if (r.w !== 'task' && r.w !== 'fg' && r.w !== 'local') return null
  const e = str(r.e, 12)
  const f = str(r.f, 40)
  const v = str(r.v, 40)
  const x = str(r.x ?? '', 40)
  const k = str(r.k ?? '', 60)
  if (e === null || f === null || v === null || x === null || k === null) return null
  const out: Receipt = { t: r.t, w: r.w, e, p: r.p === 0 || r.p === 1 ? r.p : null, f, v }
  if (x) out.x = x
  if (k) out.k = k
  return out
}

/** Make a value safe for the ring: short, plain, never free text. */
export function clip(v: string, max: number): string {
  return v.replace(/[^A-Za-z0-9_.,:-]/g, '_').slice(0, max)
}

/**
 * One socket close as this phone saw it (item 4 of A6.1: the backend logs 1006 every couple of
 * minutes). by = `app` when HQ closed it on purpose (r says why), `remote` when the other side or
 * the network closed it (c is the code the socket reported).
 *  t: when · b: the phone's local backend id (first 8 chars) · by · c: close code · r: our reason
 *  s: app state at the time · d: seconds the socket was open (-1 = never opened)
 */
export interface LinkClose {
  t: number
  b: string
  by: 'app' | 'remote'
  c: number
  r: string
  s: string
  d: number
}

export function parseLinkClose(raw: unknown): LinkClose | null {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null
  if (!r || typeof r.t !== 'number' || !Number.isFinite(r.t)) return null
  if (r.by !== 'app' && r.by !== 'remote') return null
  const b = str(r.b, 8)
  const reason = str(r.r ?? '', 24)
  const s = str(r.s ?? '', 12)
  if (b === null || reason === null || s === null) return null
  const c = typeof r.c === 'number' && Number.isInteger(r.c) ? r.c : 0
  const d = typeof r.d === 'number' && Number.isFinite(r.d) ? Math.round(r.d) : -1
  return { t: r.t, b, by: r.by, c, r: reason, s, d }
}

export function receiptRing(kv: KeyValueStore): Ring<Receipt> {
  return new Ring(kv, RECEIPTS_KEY, { max: MAX_RECEIPTS, maxBytes: MAX_RING_BYTES, parse: parseReceipt })
}

export function linkRing(kv: KeyValueStore): Ring<LinkClose> {
  return new Ring(kv, LINKS_KEY, { max: MAX_LINKS, maxBytes: MAX_RING_BYTES, parse: parseLinkClose })
}

// ------------------------------------------------------------------ notes

export const NOTES_KEY = 'hq.diag.notes.v1'
export const MAX_NOTES = 20

/**
 * One thing the app noticed but chose not to act on (D7b: a live session no profile owns, so it
 * counts for no agent face). Codes and counts only, never ids of chats or content.
 *  t: when · b: the phone's local backend id (first 8 chars) · k: what (`unattributed_live`)
 *  n: how many
 */
export interface Note {
  t: number
  b: string
  k: string
  n: number
}

export function parseNote(raw: unknown): Note | null {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null
  if (!r || typeof r.t !== 'number' || !Number.isFinite(r.t)) return null
  const b = str(r.b, 8)
  const k = str(r.k, 24)
  if (b === null || k === null || !k) return null
  const n = typeof r.n === 'number' && Number.isInteger(r.n) && r.n >= 0 ? r.n : 0
  return { t: r.t, b, k, n }
}

export function noteRing(kv: KeyValueStore): Ring<Note> {
  return new Ring(kv, NOTES_KEY, { max: MAX_NOTES, maxBytes: MAX_RING_BYTES, parse: parseNote })
}
