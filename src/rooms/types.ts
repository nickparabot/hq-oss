/**
 * B2 room shapes as the phone parses them (HQ v2 chats spec Part B.2). Everything here comes from
 * `groups.list` / `groups.state` / `groups.log`; the wire contract is
 * `src/hermes/shared/src/gateway-contract.generated.ts` (Room, RoomMember, RoomEvent, RoomActor,
 * RoomDriverStatus). Parsing is defensive: a missing or mistyped field reads as empty, never throws.
 */

export interface RoomRosterMember {
  /** `RoomMember.member_id`, the server-owned identity the roster is keyed by (RC-7). */
  memberId: string
  profile: string
  /** What to show; falls back to `profile`, then the member id. */
  displayName: string
  handle: string
}

export interface RoomActorRef {
  /** Server-owned `actor.kind` (`user` / `member` / `gateway` / `system`). */
  kind: string
  /** Server-owned `actor.id`. The speaker is resolved from this, never from display_name. */
  id: string
}

export interface RoomEventView {
  roomId: string
  seq: number
  eventId: string
  kind: string
  actor: RoomActorRef
  payload: Record<string, unknown>
  createdAt: number
}

export interface RoomSummary {
  roomId: string
  name: string
  members: RoomRosterMember[]
  authorityGatewayId: string
  authorityEpoch: number
  revision: number
  createdAt: number
  updatedAt: number
  latestSeq: number
  disbandedAt: number | null
  /**
   * The latest room line as `groups.list` sends it. The 0.22.2/0.23 `Room` contract has **no**
   * preview field, so this reads empty today and the Home row falls back to the member count and
   * time. Kept as an optional read so a backend that adds the field is picked up without a change
   * here (gateway gap recorded as FU on the card).
   */
  latestLine: string
}

export interface RoomAuthority {
  gatewayId: string
  epoch: number
}

/** A `groups.state.driver_status.pending_actions` row, the parts B2 renders. */
export interface PendingRoomAction {
  kind: string
  roomId: string
  memberId: string
  taskId: string
  requestId: string
  sessionId: string
  /** The redacted command, or '' when the payload carried none. */
  command: string
  /**
   * The working directory. `null` means the payload had **no `cwd` key at all** — the 0.22.2 era
   * (spec B.2 C-4, FU-B7) — which is not the same as an empty one, and disables Approve.
   */
  cwd: string | null
  executionGeneration: number
}

export interface RoomDriverStatusView {
  running: boolean
  working: boolean
  blocked: boolean
  pendingActions: PendingRoomAction[]
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

function rec(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}

export function parseMember(raw: unknown): RoomRosterMember {
  const m = rec(raw)
  const memberId = str(m.member_id)
  const profile = str(m.profile)
  return {
    memberId,
    profile,
    displayName: str(m.display_name) || profile || memberId,
    handle: str(m.handle)
  }
}

export function parseRoom(raw: unknown): RoomSummary | null {
  const r = rec(raw)
  const roomId = str(r.room_id)
  if (!roomId) return null
  const members = Array.isArray(r.members) ? r.members.map(parseMember).filter((m) => m.memberId) : []
  const disbanded = r.disbanded_at
  return {
    roomId,
    name: str(r.name),
    members,
    authorityGatewayId: str(r.authority_gateway_id),
    authorityEpoch: num(r.authority_epoch),
    revision: num(r.revision),
    createdAt: num(r.created_at),
    updatedAt: num(r.updated_at),
    latestSeq: num(r.latest_seq),
    disbandedAt: typeof disbanded === 'number' ? disbanded : null,
    latestLine: str(r.latest_line) || str(r.latest) || str(r.preview)
  }
}

export function parseRoomList(raw: unknown): { rooms: RoomSummary[]; nextOffset: number | null } {
  const r = rec(raw)
  const rooms = Array.isArray(r.rooms) ? r.rooms.map(parseRoom).filter((x): x is RoomSummary => x !== null) : []
  const next = r.next_offset
  return { rooms, nextOffset: typeof next === 'number' ? next : null }
}

export function parseEvent(raw: unknown): RoomEventView | null {
  const e = rec(raw)
  const seq = num(e.seq)
  const eventId = str(e.event_id)
  if (!eventId && !seq) return null
  const actor = rec(e.actor)
  return {
    roomId: str(e.room_id),
    seq,
    eventId,
    kind: str(e.kind),
    actor: { kind: str(actor.kind), id: str(actor.id) },
    payload: rec(e.payload),
    createdAt: num(e.created_at)
  }
}

export function parseAuthority(raw: unknown): RoomAuthority {
  const a = rec(raw)
  return { gatewayId: str(a.gateway_id), epoch: num(a.epoch) }
}

export function parsePendingAction(raw: unknown, roomId: string): PendingRoomAction {
  const a = rec(raw)
  // `cwd` is null when the key is absent (0.22.2) and the empty string when present but empty.
  const cwd = typeof a.cwd === 'string' ? a.cwd : null
  return {
    kind: str(a.kind),
    roomId: str(a.room_id) || roomId,
    memberId: str(a.member_id),
    taskId: str(a.task_id),
    requestId: str(a.request_id),
    sessionId: str(a.session_id),
    command: str(a.command),
    cwd,
    executionGeneration: num(a.execution_generation)
  }
}

export function parseDriverStatus(raw: unknown, roomId: string): RoomDriverStatusView | null {
  if (!raw || typeof raw !== 'object') return null
  const d = rec(raw)
  const actions = Array.isArray(d.pending_actions) ? d.pending_actions.map((a) => parsePendingAction(a, roomId)) : []
  return { running: d.running === true, working: d.working === true, blocked: d.blocked === true, pendingActions: actions }
}
