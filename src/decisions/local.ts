/**
 * Device-local decision state (never sent anywhere): snoozes (AC-28) and the high-risk approval
 * log behind the Inbox's daily count and the "Slow down" interstitial (AC-23a, B.6).
 *
 * Stored as small JSON blobs in expo-secure-store (the app's only persistent store); bounded so a
 * busy day can't grow them without limit. A missing or unreadable value means "nothing stored".
 */
export interface LocalStore {
  getItemAsync(key: string): Promise<string | null>
  setItemAsync(key: string, value: string): Promise<void>
  deleteItemAsync(key: string): Promise<void>
}

export const SNOOZE_KEY = 'hq.inbox.snooze.v1'
export const APPROVALS_KEY = 'hq.inbox.approvals.v1'
const MAX_SNOOZES = 200
const MAX_APPROVALS = 500

export interface Snooze {
  until: number
  /** Content version when snoozed: an item that changes comes back at once (AC-28). */
  version: string
}

/** 1 hour from now. */
export function snoozeHour(now: number): number {
  return now + 60 * 60_000
}

/** The next 08:00 local time strictly after `now`. */
export function snoozeMorning(now: number): number {
  const d = new Date(now)
  d.setHours(8, 0, 0, 0)
  if (d.getTime() <= now) d.setDate(d.getDate() + 1)
  return d.getTime()
}

async function readJson<T>(store: LocalStore, key: string, fallback: T): Promise<T> {
  try {
    const raw = await store.getItemAsync(key)
    return raw ? (JSON.parse(raw) as T) : fallback
  } catch {
    return fallback
  }
}

export class SnoozeBook {
  private readonly store: LocalStore
  private cache: Record<string, Snooze> | null = null
  constructor(store: LocalStore) {
    this.store = store
  }

  async load(now: number): Promise<Record<string, Snooze>> {
    if (!this.cache) {
      const raw = await readJson<Record<string, unknown>>(this.store, SNOOZE_KEY, {})
      const clean: Record<string, Snooze> = {}
      for (const [k, v] of Object.entries(raw && typeof raw === 'object' ? raw : {})) {
        const s = v as Partial<Snooze> | null
        if (s && typeof s.until === 'number' && typeof s.version === 'string' && s.until > now) clean[k] = { until: s.until, version: s.version }
      }
      this.cache = clean
    }
    return this.cache
  }

  async snooze(key: string, version: string, until: number, now: number): Promise<void> {
    const all = { ...(await this.load(now)), [key]: { until, version } }
    const live = Object.entries(all)
      .filter(([, v]) => v.until > now)
      .sort((a, b) => b[1].until - a[1].until)
      .slice(0, MAX_SNOOZES)
    this.cache = Object.fromEntries(live)
    await this.store.setItemAsync(SNOOZE_KEY, JSON.stringify(this.cache))
  }

  async unsnooze(key: string, now: number): Promise<void> {
    const all = { ...(await this.load(now)) }
    delete all[key]
    this.cache = all
    await this.store.setItemAsync(SNOOZE_KEY, JSON.stringify(all))
  }

  /** Hidden on this device right now? Ends with the snooze or when the content changes. */
  static hides(snoozes: Record<string, Snooze>, key: string, version: string, now: number): boolean {
    const s = snoozes[key]
    return !!s && s.until > now && s.version === version
  }
}

export class ApprovalLog {
  private readonly store: LocalStore
  private cache: number[] | null = null
  constructor(store: LocalStore) {
    this.store = store
  }

  async load(): Promise<number[]> {
    if (!this.cache) {
      const raw = await readJson<unknown>(this.store, APPROVALS_KEY, [])
      this.cache = Array.isArray(raw) ? raw.filter((t): t is number => typeof t === 'number' && Number.isFinite(t)) : []
    }
    return this.cache
  }

  async record(at: number): Promise<void> {
    const dayAgo = at - 36 * 3600_000
    const next = [...(await this.load()), at].filter((t) => t > dayAgo).slice(-MAX_APPROVALS)
    this.cache = next
    await this.store.setItemAsync(APPROVALS_KEY, JSON.stringify(next))
  }

  /** High-risk approvals made on this phone since local midnight. */
  static today(log: readonly number[], now: number): number {
    const d = new Date(now)
    d.setHours(0, 0, 0, 0)
    return log.filter((t) => t >= d.getTime() && t <= now).length
  }
}
