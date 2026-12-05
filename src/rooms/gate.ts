/**
 * B2 capability gate and the phone's `groups.*` method allowlist (HQ v2 chats spec Part B.2,
 * B.4 HQ-RS-1/HQ-RS-2/HQ-RS-3; card t_ef78bdaf).
 *
 * A backend shows rooms only when `groups.capabilities` answers `driver: true` AND the method the
 * surface needs is advertised in `methods` (Nick's ruling, 2026-11-17: the gate is `driver: true`
 * *and* the method present in `capabilities.methods`) AND the connector's own `features.rooms`
 * flag says `needs_you` for that backend (C-6). Without it there is **no room surface at all** for
 * that backend — not even read-only, and no disabled or empty Rooms entry before the gate passes
 * (spec B.2).
 *
 * The flag is a capability, and a capability fails CLOSED: only `needs_you: true` with
 * `reason: 'on'` counts as on, and an unreadable or unknown flag hides rooms rather than showing a
 * surface whose waits cannot notify anyone (`roomsAvailable`). This is deliberately **not** the
 * queue's rule — a wait fails OPEN (a queued item is shown even when its state is unsure) — so do
 * not "fix" this gate to match it.
 *
 * The phone calls exactly eleven methods and nothing else. The seven authority / peer methods are
 * refused for `hq-device` credentials by the connector (FU-B6, HQ-RS-3); this module is the app's
 * half of that rule, asserted by a test on the RPC layer.
 */

/** The only `groups.*` methods the phone may call (spec B.2; 11 of the gateway's 18). */
export const PHONE_ROOM_METHODS = [
  'groups.capabilities',
  'groups.list',
  'groups.state',
  'groups.log',
  'groups.send',
  'groups.stop',
  'groups.retry',
  'groups.approve',
  'groups.rename',
  'groups.disband',
  'groups.create'
] as const

export type PhoneRoomMethod = (typeof PHONE_ROOM_METHODS)[number]

const PHONE_SET: ReadonlySet<string> = new Set(PHONE_ROOM_METHODS)

/**
 * Authority / peer methods the phone never calls and the connector refuses for `hq-device`
 * (FU-B6 P7). Listed here so the app-side allowlist test can prove the 18 methods partition
 * exactly (11 phone + 7 refused) and nothing is left unclassified.
 */
export const REFUSED_ROOM_METHODS = [
  'groups.promote',
  'groups.demote',
  'groups.replicate',
  'groups.replica_state',
  'groups.peer.invite',
  'groups.peer.register',
  'groups.peer.revoke'
] as const

/** `approval.respond` is never a room path: room approvals go through `groups.approve` only (HQ-RS-2). */
export const ROOM_NEVER_METHODS = ['approval.respond'] as const

/** True when `method` is one of the eleven the phone is allowed to call. */
export function isPhoneRoomMethod(method: string): method is PhoneRoomMethod {
  return PHONE_SET.has(method)
}

/** The capability gate: `driver: true` and the method advertised. */
export interface RoomsCapability {
  driver: boolean
  /** `groups.capabilities.methods`, as the server sent it. */
  methods: string[]
  protocolVersion: number
}

/** Parse `groups.capabilities` defensively; a missing/garbage reply is "no rooms". */
export function parseCapabilities(raw: unknown): RoomsCapability {
  const r = (raw ?? {}) as Record<string, unknown>
  const methods = Array.isArray(r.methods) ? r.methods.filter((m): m is string => typeof m === 'string') : []
  return { driver: r.driver === true, methods, protocolVersion: typeof r.protocol_version === 'number' ? r.protocol_version : 0 }
}

/**
 * Whether this backend may show a room surface at all. `driver: true` alone is not enough: the
 * read method the surface is built on must be advertised, so a backend that hosts rooms but does
 * not offer the list can never half-render.
 */
export function roomsSupported(caps: RoomsCapability, required: readonly string[] = ['groups.list', 'groups.state', 'groups.log']): boolean {
  if (!caps.driver) return false
  return required.every((m) => caps.methods.includes(m))
}

/**
 * Membership editing is read-only until `groups.capabilities.methods` advertises a roster-update
 * method (spec B.2, FU-B3). The 0.22.2 contract has none, so this is false today.
 */
export function rosterEditable(caps: RoomsCapability): boolean {
  return caps.methods.some((m) => m === 'groups.members.set' || m === 'groups.membership' || m === 'groups.roster')
}

/**
 * The connector's declared `features.rooms.reason` literals, verbatim
 * (connector/hq/hq_connector/__init__.py: `ROOMS_REASONS`). Declared here, one place, so the copy
 * table (copy.ts) can be proven total against it and a new server literal is a compile error, not a
 * silent fallback.
 */
export const ROOMS_REASONS = ['on', 'not_wired', 'connector_disabled', 'migration_pending', 'unreadable'] as const

export type RoomsReason = (typeof ROOMS_REASONS)[number]

const ROOMS_REASON_SET: ReadonlySet<string> = new Set(ROOMS_REASONS)

/** True when `reason` is one of the five literals this build declares. */
export function isRoomsReason(reason: string): reason is RoomsReason {
  return ROOMS_REASON_SET.has(reason)
}

/**
 * The connector's `features.rooms` flag: whether room needs-you can reach the queue on THIS backend.
 * `reason` is the server literal, or `null` when the reply carried a literal this build does not
 * declare (a newer backend) — the copy then says a gap, never "off".
 */
export interface RoomsFlag {
  needsYou: boolean
  reason: RoomsReason | null
}

/**
 * The phone's own couldn't-ask flag: a capabilities probe that never answered, so the state is
 * unknown. It reads as the server's `unreadable` (a gap), never as "off" — no answer is not a
 * verdict that rooms are off.
 */
export const UNASKED_ROOMS_FLAG: RoomsFlag = { needsYou: false, reason: 'unreadable' }

/**
 * Parse `features.rooms` defensively. Rule: a capability fails closed — `needsYou` is true only
 * when `needs_you` is exactly boolean `true` AND `reason` is `'on'`. An absent flag or a non-object
 * is a backend that predates rooms (`not_wired`, a fact — an older backend has not been updated for
 * rooms yet); a reason other than a declared literal resolves to `null`, so the copy shows a gap
 * rather than mislabelling it "off".
 */
export function parseRoomsFlag(raw: unknown): RoomsFlag {
  // `?? {}` would hide the absent case, so test the original value: absent/non-object is old-backend.
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { needsYou: false, reason: 'not_wired' }
  const reason = (raw as Record<string, unknown>).reason
  if (typeof reason !== 'string' || !isRoomsReason(reason)) return { needsYou: false, reason: null }
  return { needsYou: (raw as Record<string, unknown>).needs_you === true && reason === 'on', reason }
}

/**
 * The launch gate: the gateway's capability AND the connector's flag, for that backend. Both must
 * pass; the flag alone can only ever remove rooms, never add them.
 */
export function roomsAvailable(caps: RoomsCapability, flag: RoomsFlag): boolean {
  return roomsSupported(caps) && flag.needsYou
}
