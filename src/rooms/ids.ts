/**
 * Client-minted ids for a hosted room (HQ v2 chats spec Part B.2).
 *
 * `groups.send` and `groups.rename` take a client `event_id`, and `groups.create` takes a
 * client-minted `room_id`, so a retried call is idempotent instead of a duplicate (AC-RM3). The
 * ids are minted once and kept with the pending call, never regenerated on retry.
 *
 * These are uniqueness tokens, not secrets: the server treats them as opaque keys. `crypto
 * .randomUUID` is used where the runtime has it; the fallback is only a collision-resistant
 * (time + counter + Math.random) id, so nothing here is a security primitive.
 */
let counter = 0

function fallbackId(): string {
  counter = (counter + 1) % 0xffffff
  const rnd = () => Math.floor(Math.random() * 0x1000000).toString(16).padStart(6, '0')
  return `${Date.now().toString(36)}${counter.toString(36).padStart(4, '0')}${rnd()}${rnd()}`
}

function uuid(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto
  return typeof c?.randomUUID === 'function' ? c.randomUUID() : fallbackId()
}

/** A room id: unique per creation (`room-<uuid>`). */
export function newRoomId(): string {
  return `room-${uuid()}`
}

/** A client event id for one send or rename (`ev-<uuid>`). */
export function newEventId(): string {
  return `ev-${uuid()}`
}