/**
 * The push pipeline on the phone, with its I/O injected (unit-tested in push.test.ts).
 *
 *   handleHint: data message {v,b,e,p} → paired backend → GET events/<e> (≤ 10 s, device-
 *   authenticated TLS) → rules (channel switch, mute, quiet hours, silenced) → a notification built
 *   locally → badge. If the fetch fails, a generic notification on the channel the p bit selects
 *   (AC-39a). A push for an event that is gone or already answered posts nothing.
 *
 *   syncRegistration: hand this phone's push token to one backend (POST push/registration
 *   {token, platform, channels}); remember the relay id it answers with. Skipped while nothing
 *   changed and the last registration is under a day old.
 *
 * Pure: no React Native imports.
 */
import { BackendHttpError } from '../backends/client'
import type { BackendRecord } from '../backends/store'
import { b64urlEncode, sha256, utf8 } from '../pairing/bytes'
import { fallbackChannel, type ChannelId } from './channels'
import { collapse, collapseKey, decide, renderEvent, renderFallback, type NotifyPrefs, type Rendered } from './policy'
import type { PushBook, RegState } from './store'
import { BACKEND_ID_RE, parseEvent, parseHint, type PushEvent } from './wire'

export const FETCH_TIMEOUT_MS = 10_000
export const REREGISTER_MS = 24 * 3600_000
export const RETRY_FAILED_MS = 15 * 60_000
/** Backends asked for an event whose relay id is not mapped yet. */
export const MAX_PROBE = 3

export type PushProviderName = 'fcm' | 'apns'

/** What the app shows. `data` is the tap target; it never holds content. */
export interface LocalNotification extends Rendered {
  identifier: string
  group: string
  data: { hq: 'event'; backend: string; event: string }
}

export interface EventApi {
  event(eventId: string): Promise<unknown>
  pushRegister(body: { token: string; platform: PushProviderName; channels: ChannelId[] }): Promise<unknown>
  pushUnregister(): Promise<unknown>
}

export interface HandleDeps {
  book: PushBook
  backends: () => Promise<BackendRecord[]>
  api: (record: BackendRecord) => EventApi
  nickname: (record: BackendRecord) => string
  prefs: () => Promise<NotifyPrefs>
  present: (n: LocalNotification) => Promise<void>
  setBadge: (n: number) => Promise<void>
  now?: () => number
  timeoutMs?: number
  /** M-7 (local dogfood metric): event created on the backend → handled here, in ms. */
  onLatency?: (ms: number) => void
  /** Filled in for the diagnostics ring (More → Notifications → Push diagnostics). */
  trace?: HandleTrace
}

/** What happened to the event fetch: `ok`, an HTTP status, `timeout` or an error class. */
export interface HandleTrace {
  fetch?: string
}

/** A short, content-free name for why a fetch failed (never the message: it may hold a URL). */
export function fetchResult(error: unknown): string {
  if (error instanceof BackendHttpError) return String(error.status)
  if (error instanceof Error) return error.message === 'timeout' ? 'timeout' : (error.name || 'Error').slice(0, 40)
  return 'error'
}

export type HandleOutcome =
  | 'not_ours'
  | 'unknown_backend'
  | 'duplicate'
  | 'gone'
  | 'resolved'
  | 'posted'
  | 'posted_fallback'
  | `skipped_${'channel_off' | 'muted' | 'quiet' | 'silenced' | 'resolved'}`

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    p.finally(() => clearTimeout(t)),
    new Promise<T>((_, reject) => {
      t = setTimeout(() => reject(new Error('timeout')), ms)
    })
  ])
}

export function notificationId(backendId: string, channel: ChannelId): string {
  return `hq.${backendId}.${channel}`
}

export async function handleHint(raw: unknown, deps: HandleDeps): Promise<HandleOutcome> {
  const hint = parseHint(raw)
  if (!hint) return 'not_ours'
  const timeout = deps.timeoutMs ?? FETCH_TIMEOUT_MS
  const active = (await deps.backends()).filter((r) => r.status === 'active')
  const localId = await deps.book.backendFor(hint.b)
  let record = localId ? active.find((r) => r.id === localId) : undefined
  let prefetched: unknown
  if (!record) {
    // The backend enrolled with the relay after this phone registered, so its `b` is not known
    // yet. Event ids are random, so only the backend that made it answers; its reply names the
    // relay id, which is checked and then remembered. At most MAX_PROBE backends are asked.
    const state = await deps.book.read()
    const candidates = active.filter((r) => !state.backends[r.id]?.relayId).slice(0, MAX_PROBE)
    for (const c of candidates) {
      try {
        const raw = await withTimeout(deps.api(c).event(hint.e), timeout)
        if (deps.trace) deps.trace.fetch = 'ok'
        if ((raw as { backend_id?: unknown } | null)?.backend_id === hint.b) {
          record = c
          prefetched = raw
          await deps.book.setBackend(c.id, { relayId: hint.b })
          break
        }
      } catch (error) {
        // Not this one.
        if (deps.trace) deps.trace.fetch = fetchResult(error)
      }
    }
  }
  if (!record) return 'unknown_backend'
  if (!(await deps.book.markSeen(`${record.id}:${hint.e}`))) return 'duplicate'

  const now = deps.now?.() ?? Date.now()
  let event: PushEvent | null = null
  try {
    event = parseEvent(prefetched ?? (await withTimeout(deps.api(record).event(hint.e), timeout)), hint.e)
    if (deps.trace) deps.trace.fetch = event ? 'ok' : 'bad_reply'
  } catch (error) {
    if (deps.trace) deps.trace.fetch = fetchResult(error)
    // AC-41: a pruned or unknown event posts nothing; the Inbox has the truth.
    if (error instanceof BackendHttpError && error.status === 404) return 'gone'
    event = null
  }
  if (event && event.createdAt > 0) deps.onLatency?.(now - event.createdAt * 1000)
  const prefs = await deps.prefs()

  if (event?.openDecisions != null) {
    await deps.book.setBackend(record.id, { open: event.openDecisions })
    const ids = (await deps.backends()).filter((r) => r.status === 'active').map((r) => r.id)
    await deps.setBadge(await deps.book.badge(ids)).catch(() => undefined)
  }

  const channel = event ? event.channel : fallbackChannel(hint.p)
  const verdict = decide(channel, { prefs, backendId: record.id, now, local: new Date(now), silenced: event?.silenced, resolved: event?.state === 'resolved' })
  if (!verdict.post) return verdict.reason === 'resolved' ? 'resolved' : `skipped_${verdict.reason}`

  const key = collapseKey(record.id, channel)
  const count = await deps.book.update((s) => {
    const r = collapse(s.collapse, key, now)
    s.collapse = r.book
    return r.count
  })
  const text = event ? renderEvent(event, deps.nickname(record), count) : renderFallback(hint.p, deps.nickname(record))
  await deps.present({
    ...text,
    identifier: notificationId(record.id, channel),
    group: `hq.${record.id}`,
    data: { hq: 'event', backend: record.id, event: hint.e }
  })
  return event ? 'posted' : 'posted_fallback'
}

// ------------------------------------------------------------------ registration

export interface RegisterInput {
  record: BackendRecord
  token: string
  provider: PushProviderName
  channels: ChannelId[]
  book: PushBook
  api: EventApi
  now?: number
  force?: boolean
}

export function registrationSig(token: string, provider: string, channels: readonly string[]): string {
  return b64urlEncode(sha256(utf8(`${provider}\n${token}\n${[...channels].sort().join(',')}`))).slice(0, 22)
}

function regState(error: unknown): RegState {
  const status = error instanceof BackendHttpError ? error.status : 0
  if (status === 404) return 'unavailable'
  if (status === 401 || status === 403) return 'refused'
  if (status === 429) return 'rate_limited'
  return 'error'
}

/** One backend. Never throws; returns the state stored. */
export async function syncRegistration(input: RegisterInput): Promise<RegState> {
  const now = input.now ?? Date.now()
  const sig = registrationSig(input.token, input.provider, input.channels)
  const prev = (await input.book.read()).backends[input.record.id]
  if (!input.force && prev) {
    const fresh = prev.sig === sig && prev.state === 'registered' && now - prev.syncedAt < REREGISTER_MS
    // Not registered yet (relay not enrolled, route not on the edge allowlist, an error): ask
    // again at most every 15 minutes.
    const backoff = prev.sig === sig && prev.state !== 'registered' && now - prev.triedAt < RETRY_FAILED_MS
    if (fresh || backoff) return prev.state
  }
  try {
    const r = (await input.api.pushRegister({ token: input.token, platform: input.provider, channels: input.channels })) as { backend_id?: unknown; relay_enrolled?: unknown } | null
    const relayId = typeof r?.backend_id === 'string' && BACKEND_ID_RE.test(r.backend_id) ? r.backend_id : null
    const state: RegState = relayId && r?.relay_enrolled !== false ? 'registered' : 'relay_pending'
    await input.book.setBackend(input.record.id, { relayId, state, sig, syncedAt: now, triedAt: now })
    return state
  } catch (error) {
    const state = regState(error)
    await input.book.setBackend(input.record.id, { state, sig, triedAt: now })
    return state
  }
}
