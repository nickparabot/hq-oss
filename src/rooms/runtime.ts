/**
 * The app-side wiring for the rooms store (HQ v2 chats spec Part B.2).
 *
 * `RoomsStore` takes its RPC factory, its cache and its clock injected so every rule is unit
 * tested with fakes (store.test.ts). This is the one place the real ones are supplied:
 *  - RPC: the backend's own gateway socket (`liveFor(record).conn.request`), the same connection
 *    chat uses. There is no REST route and no second socket (HQ-RS-3: the eleven methods ride
 *    `/api/ws`).
 *  - cache: the encrypted content cache (SR-19). It is wiped with the backend or on revoke
 *    (AC-65), which is what removes room logs from the device.
 */
import { liveFor } from '../chat/runtime'
import { contentCache } from '../storage/content'
import { onBackendWiped, registry, roomsFlagFor } from '../backends'
import type { BackendRecord } from '../backends/store'
import { RoomRpc } from './api'
import { roomsStore } from './store'

/** A `RoomRpc` on this backend's gateway socket. */
export function roomRpcFor(record: BackendRecord): RoomRpc {
  const conn = liveFor(record).conn
  return new RoomRpc({ request: (method, params, timeoutMs) => conn.request(method, params, timeoutMs) })
}

let configured = false

/** Wire the singleton store once, from whichever screen mounts first. */
export function configureRooms(): void {
  if (configured) return
  configured = true
  roomsStore.configure({ rpc: roomRpcFor, cache: contentCache, flag: roomsFlagFor })
  // F5 (t_71144293): the store holds room names, transcripts, needs and the pending-approval memory
  // in memory; `forget` is the only thing that drops them, and nothing called it. Every removal path
  // — unpair, self-revoke, a confirmed server revoke — goes through this hook set (SR-19, RC-8).
  onBackendWiped((id) => roomsStore.forget(id))
}

/** The flag as a primitive, so a change is detectable without depending on object identity. */
function flagKey(record: Pick<BackendRecord, 'id'>): string {
  const flag = roomsFlagFor(record)
  return `${flag.needsYou ? 'on' : 'off'}:${flag.reason ?? 'undeclared'}`
}

/**
 * F3 (t_71144293): follow this backend's connector flag and re-run the gate when it changes.
 *
 * The app refreshes the registry on resume (`AppState === 'active'`) and on app open; without this
 * the store kept whatever it resolved at first mount, so a kill switch flipped on the backend could
 * not reach an open screen ("stale `on` survives resume"), and a flag that answered after the first
 * load could never turn rooms on. Returns its unsubscribe.
 */
export function watchRoomsGate(record: BackendRecord): () => void {
  let last = flagKey(record)
  return registry.subscribe(() => {
    const next = flagKey(record)
    if (next === last) return
    last = next
    void roomsStore.load(record)
  })
}
