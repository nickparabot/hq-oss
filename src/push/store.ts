/**
 * What this phone remembers for push, in expo-secure-store under `hq.push.v1` (G10). Ids and
 * counts only: the relay backend id each backend reported (to map an incoming `b` to a paired
 * backend), the registration state, a hash of the token last registered (never the token), the
 * open-decision count per backend (the badge), the collapse book and recently handled event ids.
 *
 * Every removal path wipes the backend's entry (src/push/runtime.ts registers the wipe hook).
 * Pure: the key-value store is injected.
 */
import type { KeyValueStore } from '../backends/store'
import type { ChannelId } from './channels'
import type { CollapseBook, NotifyPrefs } from './policy'
import { normalisePrefs } from './policy'

export const PUSH_KEY = 'hq.push.v1'
export const PREFS_KEY = 'hq.notify.v1'

export type RegState = 'registered' | 'relay_pending' | 'unavailable' | 'refused' | 'rate_limited' | 'error'

export interface BackendPush {
  /** The relay `b` for this backend (from POST push/registration). */
  relayId: string | null
  state: RegState
  /** sha256(token|platform|channels), base64url, first 22 chars. */
  sig: string
  /** Epoch ms of the last successful registration. */
  syncedAt: number
  /** Epoch ms of the last attempt. */
  triedAt: number
  /** Open decisions on this backend as last seen (badge share). */
  open: number
}

export interface PushState {
  backends: Record<string, BackendPush>
  collapse: CollapseBook
  /** Event ids handled recently, newest last (dedupe across foreground + background delivery). */
  seen: string[]
  /** Epoch ms the user said "Not now" to the notification card (AC-78). */
  promptDismissedAt: number | null
  /** A6.1 Push diagnostics: a short hash of the FCM token (never the token) and when it was first seen. */
  token: { hash: string; since: number } | null
}

export const MAX_SEEN = 100

function empty(): PushState {
  return { backends: {}, collapse: {}, seen: [], promptDismissedAt: null, token: null }
}

function parseState(raw: string | null): PushState {
  if (!raw) return empty()
  try {
    const r = JSON.parse(raw) as Partial<PushState>
    const s = empty()
    if (r.backends && typeof r.backends === 'object') s.backends = r.backends
    if (r.collapse && typeof r.collapse === 'object') s.collapse = r.collapse
    if (Array.isArray(r.seen)) s.seen = r.seen.filter((x) => typeof x === 'string').slice(-MAX_SEEN)
    if (typeof r.promptDismissedAt === 'number') s.promptDismissedAt = r.promptDismissedAt
    const t = r.token
    if (t && typeof t.hash === 'string' && /^[A-Za-z0-9_-]{1,16}$/.test(t.hash) && typeof t.since === 'number') s.token = { hash: t.hash, since: t.since }
    return s
  } catch {
    return empty()
  }
}

export const EMPTY_BACKEND: BackendPush = { relayId: null, state: 'error', sig: '', syncedAt: 0, triedAt: 0, open: 0 }

/**
 * Serialised read-modify-write: the background task and the app can both touch the book in one
 * JS runtime, and two pushes can arrive together.
 */
export class PushBook {
  private readonly kv: KeyValueStore
  private queue: Promise<unknown> = Promise.resolve()
  constructor(kv: KeyValueStore) {
    this.kv = kv
  }

  async read(): Promise<PushState> {
    await this.queue.catch(() => undefined)
    return parseState(await this.kv.getItemAsync(PUSH_KEY))
  }

  update<T>(fn: (s: PushState) => T): Promise<T> {
    const run = this.queue.catch(() => undefined).then(async () => {
      const s = parseState(await this.kv.getItemAsync(PUSH_KEY))
      const out = fn(s)
      await this.kv.setItemAsync(PUSH_KEY, JSON.stringify(s))
      return out
    })
    this.queue = run
    return run
  }

  /** The paired backend (local id) a relay `b` belongs to. */
  async backendFor(relayId: string): Promise<string | null> {
    const s = await this.read()
    return Object.entries(s.backends).find(([, v]) => v.relayId === relayId)?.[0] ?? null
  }

  setBackend(id: string, patch: Partial<BackendPush>): Promise<BackendPush> {
    return this.update((s) => {
      const next = { ...EMPTY_BACKEND, ...s.backends[id], ...patch }
      // A relay id belongs to one backend: drop it from any stale entry.
      if (next.relayId) for (const [k, v] of Object.entries(s.backends)) if (k !== id && v.relayId === next.relayId) s.backends[k] = { ...v, relayId: null }
      s.backends[id] = next
      return next
    })
  }

  /** Mark an event handled; false when it already was. */
  markSeen(eventId: string): Promise<boolean> {
    return this.update((s) => {
      if (s.seen.includes(eventId)) return false
      s.seen = [...s.seen, eventId].slice(-MAX_SEEN)
      return true
    })
  }

  wipe(id: string): Promise<void> {
    return this.update((s) => {
      delete s.backends[id]
      for (const k of Object.keys(s.collapse)) if (k.startsWith(`${id}|`)) delete s.collapse[k]
    })
  }

  /** The badge: open decisions across the given (still paired) backends. */
  async badge(ids: readonly string[]): Promise<number> {
    const s = await this.read()
    return ids.reduce((n, id) => n + (s.backends[id]?.open ?? 0), 0)
  }
}

export class PrefsStore {
  private readonly kv: KeyValueStore
  private cached: NotifyPrefs | null = null
  constructor(kv: KeyValueStore) {
    this.kv = kv
  }

  async load(): Promise<NotifyPrefs> {
    if (this.cached) return this.cached
    let raw: unknown = null
    try {
      raw = JSON.parse((await this.kv.getItemAsync(PREFS_KEY)) ?? 'null')
    } catch {
      raw = null
    }
    this.cached = normalisePrefs(raw)
    return this.cached
  }

  async save(prefs: NotifyPrefs): Promise<NotifyPrefs> {
    const next = normalisePrefs(prefs)
    await this.kv.setItemAsync(PREFS_KEY, JSON.stringify(next))
    this.cached = next
    return next
  }

  async setChannel(id: ChannelId, on: boolean): Promise<NotifyPrefs> {
    const p = await this.load()
    return this.save({ ...p, channels: { ...p.channels, [id]: on } })
  }

  /** Drop a forgotten backend's mute (SR-19: nothing about it outlives it). */
  async wipeBackend(id: string): Promise<void> {
    const p = await this.load()
    if (!(id in p.mutes)) return
    const mutes = { ...p.mutes }
    delete mutes[id]
    await this.save({ ...p, mutes })
  }
}
