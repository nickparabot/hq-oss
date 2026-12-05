/**
 * Dogfood metrics on the phone (PRD §15: M-6 crash-free sessions, M-7 push latency p95, M-8
 * foreground reconnect p50, M-9 "Slow down" interstitials per week). AC-62, SR-22:
 *
 *  - Local counters only. Nothing is sent anywhere: HQ has no crash, analytics or telemetry SDK.
 *    Kuda reads the numbers in Diagnostics and reports them in the weekly check (M-10).
 *  - Numbers and timestamps only: no message content, commands, ids, hosts or tokens.
 *  - Bounded: the last 50 samples per timing, slow-downs for 8 weeks, and the whole stored JSON at
 *    most MAX_BLOB_BYTES (Anton A8 N-8: SecureStore warns above 2048 bytes and may refuse larger
 *    values on some devices). When over, the oldest samples go first, longest list first.
 *
 * A "session" is one stretch in the foreground. A crash is a cold start that finds the previous
 * session still marked open (the app died in the foreground without reaching the background).
 *
 * Pure: storage and the clock are injected; src/metrics/index.ts wires them.
 */

export const METRICS_KEY = 'hq.metrics.dogfood.v1'
export const MAX_SAMPLES = 50
/** Under SecureStore's 2048-byte value limit, with room for the key-wrapping overhead. */
export const MAX_BLOB_BYTES = 1900
/** Timing samples kept before slow-downs are trimmed to fit (p95 of 20 is still a usable signal). */
export const MIN_SAMPLES = 20
const WEEK_MS = 7 * 86_400_000
const KEEP_MS = 8 * WEEK_MS

export interface MetricsStore {
  getItemAsync(key: string): Promise<string | null>
  setItemAsync(key: string, value: string): Promise<void>
}

export interface MetricsData {
  v: 1
  since: number
  sessions: number
  crashes: number
  open: boolean
  pushMs: number[]
  reconnectMs: number[]
  slowDowns: number[]
}

export interface MetricsSummary {
  since: number
  sessions: number
  crashFreePct: number | null
  pushP95Ms: number | null
  pushSamples: number
  reconnectP50Ms: number | null
  reconnectSamples: number
  slowDownsThisWeek: number
  slowDownsPerWeek: number | null
}

function empty(now: number): MetricsData {
  return { v: 1, since: now, sessions: 0, crashes: 0, open: false, pushMs: [], reconnectMs: [], slowDowns: [] }
}

const nums = (v: unknown): number[] => (Array.isArray(v) ? v.filter((x): x is number => typeof x === 'number' && Number.isFinite(x) && x >= 0) : [])
const count = (v: unknown): number => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : 0)

export function parseMetrics(raw: string | null, now: number): MetricsData {
  if (!raw) return empty(now)
  try {
    const r = JSON.parse(raw) as Record<string, unknown>
    if (r?.v !== 1) return empty(now)
    return {
      v: 1,
      since: typeof r.since === 'number' ? r.since : now,
      sessions: count(r.sessions),
      crashes: count(r.crashes),
      open: r.open === true,
      pushMs: nums(r.pushMs).slice(-MAX_SAMPLES),
      reconnectMs: nums(r.reconnectMs).slice(-MAX_SAMPLES),
      slowDowns: nums(r.slowDowns).filter((t) => now - t < KEEP_MS)
    }
  } catch {
    return empty(now)
  }
}

/**
 * The JSON stored for `d`, trimmed to MAX_BLOB_BYTES (ASCII only, so chars = bytes). Timing
 * samples go first (oldest first, longer list first) down to MIN_SAMPLES each, then the oldest
 * slow-downs. That only happens past ~100 slow-downs in 8 weeks, when M-9 has failed anyway; the
 * per-week figure is then a lower bound.
 */
export function serialize(d: MetricsData): string {
  let out = JSON.stringify(d)
  while (out.length > MAX_BLOB_BYTES) {
    const timings = [d.pushMs, d.reconnectMs].filter((l) => l.length > MIN_SAMPLES)
    const list = timings.length ? timings.reduce((a, b) => (b.length > a.length ? b : a)) : d.slowDowns.length ? d.slowDowns : d.pushMs.length ? d.pushMs : d.reconnectMs
    if (!list.length) break
    list.shift()
    out = JSON.stringify(d)
  }
  return out
}

/** Nearest-rank percentile. */
export function percentile(samples: readonly number[], p: number): number | null {
  if (!samples.length) return null
  const sorted = [...samples].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))]
}

export function summarize(d: MetricsData, now: number): MetricsSummary {
  const weeks = Math.max(1, (now - d.since) / WEEK_MS)
  return {
    since: d.since,
    sessions: d.sessions,
    crashFreePct: d.sessions ? Math.round(((d.sessions - Math.min(d.crashes, d.sessions)) / d.sessions) * 1000) / 10 : null,
    pushP95Ms: percentile(d.pushMs, 95),
    pushSamples: d.pushMs.length,
    reconnectP50Ms: percentile(d.reconnectMs, 50),
    reconnectSamples: d.reconnectMs.length,
    slowDownsThisWeek: d.slowDowns.filter((t) => now - t < WEEK_MS).length,
    slowDownsPerWeek: d.slowDowns.length ? Math.round((d.slowDowns.length / Math.min(weeks, 8)) * 10) / 10 : null
  }
}

/** Serialised writes; every recorder swallows storage errors (metrics never break the app). */
export class DogfoodMetrics {
  private readonly store: MetricsStore
  private readonly now: () => number
  private chain: Promise<unknown> = Promise.resolve()
  constructor(store: MetricsStore, now: () => number = () => Date.now()) {
    this.store = store
    this.now = now
  }

  private update(fn: (d: MetricsData) => void): Promise<void> {
    const run = this.chain.then(async () => {
      const now = this.now()
      const d = parseMetrics(await this.store.getItemAsync(METRICS_KEY), now)
      fn(d)
      await this.store.setItemAsync(METRICS_KEY, serialize(d))
    })
    this.chain = run.catch(() => undefined)
    return run.catch(() => undefined)
  }

  /** Cold start: count a crash if the last session never reached the background. */
  coldStart(): Promise<void> {
    return this.update((d) => {
      if (d.open) d.crashes += 1
      d.sessions += 1
      d.open = true
    })
  }

  appState(state: string): Promise<void> {
    if (state === 'background')
      return this.update((d) => {
        d.open = false
      })
    if (state === 'active')
      return this.update((d) => {
        if (!d.open) d.sessions += 1
        d.open = true
      })
    return Promise.resolve()
  }

  /** M-7: event created on the backend → shown here. Clock skew can make it negative: dropped. */
  pushLatency(ms: number): Promise<void> {
    if (!Number.isFinite(ms) || ms < 0 || ms > 86_400_000) return Promise.resolve()
    return this.update((d) => {
      d.pushMs = [...d.pushMs, Math.round(ms)].slice(-MAX_SAMPLES)
    })
  }

  /** M-8: socket start → gateway.ready. */
  reconnect(ms: number): Promise<void> {
    if (!Number.isFinite(ms) || ms < 0 || ms > 600_000) return Promise.resolve()
    return this.update((d) => {
      d.reconnectMs = [...d.reconnectMs, Math.round(ms)].slice(-MAX_SAMPLES)
    })
  }

  /** M-9: one "Slow down" interstitial shown. */
  slowDown(): Promise<void> {
    return this.update((d) => {
      d.slowDowns = [...d.slowDowns, this.now()]
    })
  }

  async summary(): Promise<MetricsSummary> {
    await this.chain
    const now = this.now()
    return summarize(parseMetrics(await this.store.getItemAsync(METRICS_KEY).catch(() => null), now), now)
  }

  reset(): Promise<void> {
    return this.update((d) => {
      Object.assign(d, empty(this.now()), { open: d.open })
    })
  }
}
