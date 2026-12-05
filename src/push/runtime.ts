/**
 * App wiring for push (React Native side; the rules live in the pure modules beside this file).
 *
 *  - `handlePushPayload` runs for every data message: in the foreground, in the background and,
 *    on Android, with the app closed (a headless JS run started by expo-task-manager). It is
 *    defined at module scope from index.ts (src/push/background.ts).
 *  - `startPush` runs once the app UI is up: channels (AC-77, first launch), tap routing
 *    (AC-41), token refresh, and the per-backend registration.
 *  - Every removal path drops the backend's push state; forgetting a backend first tells it to
 *    drop this phone's token (DELETE push/registration), best effort, before the keys go.
 *  - A6.1: every data message, from either path, leaves a receipt in the diagnostics ring
 *    (src/diagnostics); the channels are (re)created before the first post of each JS runtime,
 *    so a headless run never posts to a channel that doesn't exist.
 */
import * as SecureStore from 'expo-secure-store'
import { useSyncExternalStore } from 'react'

import { backendName, backendStore, clientFor, onBackendWiped, onBeforeForget } from '../backends'
import type { BackendRecord } from '../backends/store'
import { recordReceipt } from '../diagnostics'
import { clip, type ReceiptPath } from '../diagnostics/ring'
import { createLogger } from '../log'
import { metrics } from '../metrics'
import { b64urlEncode, sha256, utf8 } from '../pairing/bytes'
import { pushTransport, type ChannelSystemState, type PermissionState, type PushSupport } from '../platform/push'
import { CHANNELS, type ChannelId } from './channels'
import { handleHint, syncRegistration, type EventApi, type HandleOutcome, type HandleTrace } from './pipeline'
import { enabledChannels, muteUntil, type MuteChoice, type NotifyPrefs, type QuietHours } from './policy'
import { PrefsStore, PushBook, type PushState } from './store'
import { parseHint } from './wire'

const log = createLogger('push')

export const pushBook = new PushBook(SecureStore)
export const prefsStore = new PrefsStore(SecureStore)
export const BACKGROUND_TASK = 'hq-push-hint'

function api(record: BackendRecord): EventApi {
  return clientFor(record)
}

async function activeBackends(): Promise<BackendRecord[]> {
  return (await backendStore.list()).filter((r) => r.status === 'active')
}

let channelsReady: Promise<void> | null = null

/**
 * The channels exist before anything is posted (AC-77). Once per JS runtime: a headless run
 * (closed app) never went through startPush, and a channel the user deleted comes back with
 * its default importance. Creating an existing channel changes nothing the user set.
 */
export function ensureChannelsOnce(): Promise<void> {
  if (!channelsReady) {
    channelsReady = pushTransport.ensureChannels(CHANNELS).catch(() => {
      channelsReady = null
      log.warn('channel setup failed')
    })
  }
  return channelsReady
}

/** The data keys of a refused payload (names only, never values), for the receipt. */
function payloadKeys(payload: unknown): string {
  const top = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : null
  const data = top && top.data && typeof top.data === 'object' ? (top.data as Record<string, unknown>) : top
  return data ? clip(Object.keys(data).sort().join(','), 60) : clip(typeof payload, 60)
}

/** One data message, from the task (`task`) or the foreground listener (`fg`). Never throws. */
export async function handlePushPayload(payload: unknown, path: ReceiptPath = 'task'): Promise<HandleOutcome | 'failed'> {
  const at = Date.now()
  const trace: HandleTrace = {}
  let out: HandleOutcome | 'failed'
  let error = ''
  try {
    out = await handleHint(payload, {
      book: pushBook,
      backends: () => backendStore.list(),
      api,
      nickname: backendName,
      prefs: () => prefsStore.load(),
      present: async (n) => {
        await ensureChannelsOnce()
        await pushTransport.present(n)
      },
      setBadge: (n) => pushTransport.setBadge(n),
      onLatency: (ms) => void metrics.pushLatency(ms),
      trace
    })
    log.info('push handled', { outcome: out, path })
  } catch (e) {
    out = 'failed'
    error = e instanceof Error ? clip(e.name || 'Error', 40) : 'error'
    log.warn('push handling failed', { path })
  }
  const hint = parseHint(payload)
  await recordReceipt({
    t: at,
    w: path,
    e: hint ? clip(hint.e, 12) : '',
    p: hint ? hint.p : null,
    f: trace.fetch ?? '-',
    v: out,
    ...(error ? { x: error } : {}),
    ...(out === 'not_ours' ? { k: payloadKeys(payload) } : {})
  })
  void refreshState()
  return out
}

/** Push diagnostics: post a local notification on the approvals channel, record the result. */
export async function showLocalTest(): Promise<'posted' | 'failed'> {
  let v: 'posted' | 'failed' = 'posted'
  let x = ''
  try {
    await ensureChannelsOnce()
    await pushTransport.presentLocalTest('hq.decisions.urgent')
  } catch (e) {
    v = 'failed'
    x = e instanceof Error ? clip(e.name || 'Error', 40) : 'error'
  }
  await recordReceipt({ t: Date.now(), w: 'local', e: '', p: null, f: '-', v, ...(x ? { x } : {}) })
  return v
}

/** The FCM token is never stored or shown: a short hash, and when this phone first saw it. */
export function tokenHash(token: string): string {
  return b64urlEncode(sha256(utf8(token))).slice(0, 8)
}

async function noteToken(token: string): Promise<void> {
  const hash = tokenHash(token)
  await pushBook.update((s) => {
    if (s.token?.hash !== hash) s.token = { hash, since: Date.now() }
  })
}

// ------------------------------------------------------------------ observable status (UI)

export interface PushStatus {
  support: PushSupport
  permission: PermissionState | null
  channels: Record<string, ChannelSystemState>
  prefs: NotifyPrefs | null
  book: PushState | null
}

let status: PushStatus = { support: { ok: false, reason: 'unsupported' }, permission: null, channels: {}, prefs: null, book: null }
const listeners = new Set<() => void>()

function set(patch: Partial<PushStatus>): void {
  status = { ...status, ...patch }
  for (const fn of listeners) fn()
}

export function usePushStatus(): PushStatus {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    () => status
  )
}

export async function refreshState(): Promise<void> {
  const support = pushTransport.support()
  const [permission, channels, prefs, book] = await Promise.all([
    pushTransport.permission().catch(() => null),
    pushTransport.channelStates().catch(() => ({})),
    prefsStore.load().catch(() => null),
    pushBook.read().catch(() => null)
  ])
  set({ support, permission, channels, prefs, book })
}

// ------------------------------------------------------------------ registration

let syncing: Promise<void> | null = null

/** Register this phone's token with every active backend that needs it. Never throws. */
export function syncRegistrations(force = false): Promise<void> {
  if (syncing) return syncing
  syncing = (async () => {
    const support = pushTransport.support()
    if (!support.ok) return
    const perm = await pushTransport.permission().catch(() => null)
    if (perm?.status !== 'granted') return
    let token: string
    try {
      token = await pushTransport.token()
    } catch {
      log.warn('push token unavailable')
      return
    }
    await noteToken(token).catch(() => undefined)
    const channels = enabledChannels(await prefsStore.load())
    for (const record of await activeBackends()) {
      const state = await syncRegistration({ record, token, provider: support.provider, channels, book: pushBook, api: api(record), force })
      log.info('push registration', { state })
    }
  })()
    .catch(() => log.warn('push registration failed'))
    .finally(() => {
      syncing = null
      void refreshState()
    })
  return syncing
}

/** AC-78: asked in context (the Inbox card after the first pairing), never at first launch. */
export async function askPermission(): Promise<PermissionState | null> {
  try {
    await pushTransport.ensureChannels(CHANNELS)
    const r = await pushTransport.requestPermission()
    set({ permission: r })
    if (r.status === 'granted') await syncRegistrations(true)
    return r
  } catch {
    log.warn('notification permission request failed')
    return null
  }
}

export async function dismissPrompt(): Promise<void> {
  await pushBook.update((s) => {
    s.promptDismissedAt = Date.now()
  })
  await refreshState()
}

// ------------------------------------------------------------------ preferences (More → Notifications)

async function savePrefs(next: NotifyPrefs, reregister: boolean): Promise<void> {
  const saved = await prefsStore.save(next)
  set({ prefs: saved })
  if (reregister) void syncRegistrations(true)
}

export async function setChannelOn(id: ChannelId, on: boolean): Promise<void> {
  const p = await prefsStore.load()
  // The per-device list goes to every backend, so a switched-off channel isn't even pushed.
  await savePrefs({ ...p, channels: { ...p.channels, [id]: on } }, true)
}

export async function setQuiet(patch: Partial<QuietHours>): Promise<void> {
  const p = await prefsStore.load()
  await savePrefs({ ...p, quiet: { ...p.quiet, ...patch } }, false)
}

export async function muteBackend(id: string, choice: MuteChoice | 'unmute'): Promise<void> {
  const p = await prefsStore.load()
  const mutes = { ...p.mutes }
  if (choice === 'unmute') delete mutes[id]
  else mutes[id] = { until: muteUntil(choice, Date.now()) }
  await savePrefs({ ...p, mutes }, false)
}

// ------------------------------------------------------------------ badge (AC-42)

/** Store this backend's open-decision count and set the launcher badge to the total. */
export async function setOpenCount(backendId: string, open: number): Promise<void> {
  await pushBook.setBackend(backendId, { open: Math.max(0, open) })
  const ids = (await activeBackends()).map((r) => r.id)
  await pushTransport.setBadge(await pushBook.badge(ids)).catch(() => undefined)
}

// ------------------------------------------------------------------ start

onBackendWiped((id) => {
  void pushBook.wipe(id).catch(() => log.warn('push wipe failed'))
  void prefsStore.wipeBackend(id).catch(() => undefined)
})

// Forget: ask the backend to drop this phone's token while the keys still exist (≤ 5 s).
onBeforeForget(async (record) => {
  if (record.status !== 'active') return
  await Promise.race([clientFor(record).pushUnregister(), new Promise((r) => setTimeout(r, 5000))]).catch(() => undefined)
})

let started = false

/** Once, from the root layout. `open` receives the in-app route for a tapped notification. */
export function startPush(open: (path: string) => void): () => void {
  if (started) return () => undefined
  started = true
  // AC-77: the channels exist from first launch (creating them asks nothing of the user).
  void ensureChannelsOnce()
    .then(() => pushTransport.registerBackgroundHandler(BACKGROUND_TASK))
    .catch(() => log.warn('background handler registration failed'))
    .then(() => syncRegistrations())
  const offTap = pushTransport.onTap((data) => {
    const d = data as { backend?: unknown; event?: unknown } | null
    if (typeof d?.backend === 'string' && typeof d.event === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(d.backend) && /^[A-Za-z0-9_-]{8,64}$/.test(d.event)) {
      open(`/e/${d.backend}/${d.event}`)
    }
  })
  const offToken = pushTransport.onTokenChange(() => void syncRegistrations(true))
  // A6.1: a data message while HQ is on screen runs the same pipeline (heads-up per channel).
  // On Android the task usually runs too; the seen-list makes the second one a `duplicate`.
  const offReceived = pushTransport.onReceived((payload) => void handlePushPayload(payload, 'fg'))
  void refreshState()
  return () => {
    offTap()
    offToken()
    offReceived()
    started = false
  }
}
