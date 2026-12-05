/**
 * App wiring for paired backends: the secure-store-backed record store, the hardware key and
 * the platform fetch. Screens import from here; logic modules (client.ts, flow.ts) stay pure.
 */
import * as SecureStore from 'expo-secure-store'

import { DraftStore } from '../chat/drafts'
import { chatMarks } from '../home/chat-marks'
import { lastLoaded } from '../home/loaded-cache'
import { createLogger } from '../log'
import { hardwareDeviceKey } from '../platform/device-key'
import { contentCache } from '../storage/content'
import { wipeBackendMedia } from '../media/storage'
import { aliasFor, gateSelfRemoval, type DeviceKeyBackend } from '../pairing/key-api'
import { b64urlEncode, sha256, utf8 } from '../pairing/bytes'
import { DeviceClient, type HttpFetch } from './client'
import { Registry, roomsFlagOf } from './registry'
import { Selection } from './selection'
import { BackendStore, type BackendRecord } from './store'
import type { RoomsFlag } from '../rooms/gate'

export { backendName, colorOf, hostOf } from './identity'

const log = createLogger('backends')

export const backendStore = new BackendStore(SecureStore)
/** Unsent chat drafts (secure-store). Here, not in chat/runtime, so every removal path wipes them. */
export const drafts = new DraftStore(SecureStore)
/** Per-backend reachability, Kanban availability, waiting counts, profile names (D4). In memory. */
export const registry = new Registry()
/** The backend the switcher shows (Chats, Board, Inbox header). */
export const selection = new Selection(SecureStore)

/** Called with the backend id when it is forgotten (chat/runtime closes its live socket). */
const removalHooks = new Set<(backendId: string) => void>()
export function onBackendRemoved(fn: (backendId: string) => void): () => void {
  removalHooks.add(fn)
  return () => removalHooks.delete(fn)
}

/**
 * Called with the backend id on EVERY removal path, including a confirmed server revoke: each
 * per-backend cache (Board, Inbox) registers its wipe here, so nothing a backend sent outlives it
 * on this phone (SR-19, SR-24). Hooks must touch only that backend's data.
 */
const wipeHooks = new Set<(backendId: string) => void>()
export function onBackendWiped(fn: (backendId: string) => void): () => void {
  wipeHooks.add(fn)
  return () => wipeHooks.delete(fn)
}
onBackendWiped((id) => registry.wipe(id))

/**
 * Awaited before a forget wipes anything, while the keys still sign: e.g. push asks the backend
 * to drop this phone's token. Each hook must bound its own time and never throw.
 */
const beforeForgetHooks = new Set<(record: BackendRecord) => Promise<void>>()
export function onBeforeForget(fn: (record: BackendRecord) => Promise<void>): () => void {
  beforeForgetHooks.add(fn)
  return () => beforeForgetHooks.delete(fn)
}

async function wipeLocalData(backendId: string, closeLive: boolean): Promise<void> {
  for (const fn of closeLive ? [...removalHooks, ...wipeHooks] : wipeHooks) {
    try {
      fn(backendId)
    } catch {
      log.warn('removal hook failed')
    }
  }
  await drafts.wipeBackend(backendId).catch(() => log.warn('draft wipe failed'))
  // D8 (AC-C12, AC-C13): this phone's pins and continued-by-you set, and Home's in-memory lists.
  lastLoaded.delete(backendId)
  await chatMarks.wipeBackend(backendId).catch(() => log.warn('chat marks wipe failed'))
  // A8 (AC-65): the encrypted content cache (briefs, Inbox, transcripts) goes with the backend.
  await contentCache.wipe(backendId).catch(() => log.warn('content cache wipe failed'))
  // D3 (SR-MC-5, AC-M14): the backend's encrypted media and every plaintext view/share copy.
  await wipeBackendMedia(backendId).catch(() => log.warn('media cache wipe failed'))
}

export const deviceKeys: DeviceKeyBackend = hardwareDeviceKey
export const appFetch: HttpFetch = (url, init) => fetch(url, init)

export function clientFor(record: Pick<BackendRecord, 'id' | 'origin' | 'deviceId'>): DeviceClient {
  return new DeviceClient(record, { keys: deviceKeys, fetch: appFetch })
}

/**
 * The connector's rooms flag for a backend, from its last probe (C-6). The rooms store takes this
 * as its injected accessor (src/rooms/runtime.ts); it is read at surface entry, not cached at
 * launch, so a kill switch set on the backend reaches the screen it is for.
 */
export function roomsFlagFor(record: Pick<BackendRecord, 'id'>): RoomsFlag {
  return roomsFlagOf(registry.get(record.id))
}

/**
 * Class 3 gate for a high-risk action on this backend (B.2.6): the approval key signs a digest
 * of the action. Client-side until the connector verifies it (SR-13). Throws on cancel/failure.
 */
export async function confirmWithBiometric(record: BackendRecord, action: string, title: string, subtitle: string): Promise<void> {
  const digest = sha256(utf8(`hq-action:v1\n${record.origin}\n${record.deviceId}\n${action}\n${Date.now()}`))
  await deviceKeys.signWithBiometric(aliasFor('approval', record.id), b64urlEncode(digest), { title, subtitle, cancel: 'Cancel' })
}

/**
 * The gate for removing THIS phone (unpair, self-revoke). Same prompt as confirmWithBiometric,
 * but an invalidated approval key or a biometric lockout does not trap the phone in a pairing it
 * can't leave (SR-19, Security N-2). Never use it to revoke another device.
 */
export function confirmSelfRemoval(record: BackendRecord, title: string, subtitle: string): Promise<'confirmed' | 'bypassed' | 'not_required'> {
  return gateSelfRemoval(record.approvalKey, () => confirmWithBiometric(record, `revoke:${record.deviceId}`, title, subtitle))
}

/** Delete both Keystore keys for a backend. Missing keys are fine. */
export async function wipeKeys(record: Pick<BackendRecord, 'id'>): Promise<void> {
  for (const kind of ['transport', 'approval'] as const) {
    try {
      await deviceKeys.deleteKey(aliasFor(kind, record.id))
    } catch {
      // Already gone.
    }
  }
}

/**
 * The backend confirmed this phone is revoked (close 4403): delete the keys at once (SR-19,
 * Security N-6) but keep the record, marked revoked, so the screen can say what happened.
 * Its drafts are wiped too: the backend won't take them any more.
 */
export async function markRevoked(record: BackendRecord): Promise<BackendRecord | undefined> {
  // The socket stays: its 'revoked' state is final, and closing it would let an open chat
  // screen redial in a loop.
  await wipeLocalData(record.id, false)
  await wipeKeys(record)
  return backendStore.update(record.id, { status: 'revoked', approvalKey: false })
}

/**
 * Forget a backend on this phone (SR-19 wipe): close its live chat socket, wipe its drafts,
 * delete both keys and the record. Every removal path goes through here (Security A3 B-3).
 */
export async function forgetBackend(record: BackendRecord): Promise<void> {
  await Promise.allSettled([...beforeForgetHooks].map((fn) => fn(record)))
  await wipeLocalData(record.id, true)
  await wipeKeys(record)
  await backendStore.remove(record.id)
  selection.wipe(record.id)
}

/** Refresh every active backend over REST (app open, switcher, pull-to-refresh). Never throws. */
export async function refreshBackends(): Promise<void> {
  try {
    await registry.refreshAll(await backendStore.list(), clientFor)
  } catch {
    log.warn('backend refresh failed')
  }
}

/** Edit what this phone calls a backend and its colour (AC-8). Local only, never sent. */
export function renameBackend(id: string, patch: { displayName?: string; color?: string }): Promise<BackendRecord | undefined> {
  return backendStore.update(id, patch)
}
