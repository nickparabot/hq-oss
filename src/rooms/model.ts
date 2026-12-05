/**
 * Rooms on Home and in Needs you (HQ v2 chats spec Part B.2, R-3; AC-RM1, AC-RM4).
 *
 * On Home a room is a **Conversation**, sourced from `groups.list` (never `session.list`). The row
 * shows stacked member faces (3, then "+n"), the room name, the member count, the latest room line
 * and the time; it sorts by `updated_at` among Conversations and can be pinned and searched like any
 * chat (pins stay device-local).
 *
 * Needs you: a room `@user` mention is T0 ("<Agent> asked for you in <room>", primary "Open room");
 * a pending room clarify is T0; a pending room approval is T1 (Deny + "Approve on Desktop" — see
 * approve.ts). The room row carries the amber waiting badge while any of these is open.
 *
 * Nothing here stores approval content: a T1 item carries room/member/task ids only, never the
 * command (RC-8 — the command lives in `PendingApprovalMemory`).
 */
import { memberCountText, stackedFaces } from './roster'
import type { PendingRoomAction, RoomEventView, RoomRosterMember, RoomSummary } from './types'

export interface RoomHomeRow {
  kind: 'conversation'
  roomId: string
  name: string
  memberCount: number
  faces: RoomRosterMember[]
  /** How many members beyond the three faces ("+n"). */
  extra: number
  /** `<speaker>: <text>`, or the member count when the backend sent no preview (see RoomSummary). */
  preview: string
  /** Seconds since epoch, from `updated_at`; the Home list sorts on this. */
  lastActive: number
}

/** The Home row for one room. `latestLine` is the preview the backend sent, if any. */
export function roomHomeRow(room: RoomSummary, roster: readonly RoomRosterMember[] = room.members, latestLine = ''): RoomHomeRow {
  const { faces, extra } = stackedFaces(roster)
  const members = roster.length
  return {
    kind: 'conversation',
    roomId: room.roomId,
    name: room.name || 'Room',
    memberCount: members,
    faces,
    extra,
    preview: latestLine || memberCountText(members),
    lastActive: room.updatedAt
  }
}

/** Every room's Home row, newest activity first (they interleave with Conversations by `lastActive`). */
export function roomRows(rooms: readonly RoomSummary[], latestLineOf: (room: RoomSummary) => string = () => ''): RoomHomeRow[] {
  return rooms
    .filter((r) => !r.disbandedAt)
    .map((r) => roomHomeRow(r, r.members, latestLineOf(r)))
    .sort((a, b) => b.lastActive - a.lastActive || a.roomId.localeCompare(b.roomId))
}

export function roomMatches(row: Pick<RoomHomeRow, 'name' | 'roomId' | 'preview'>, query: string): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  return row.name.toLowerCase().includes(q) || row.roomId.toLowerCase().includes(q) || row.preview.toLowerCase().includes(q)
}

// ------------------------------------------------------------------ Needs you (R-3, AC-RM4)

export type RoomNeedsKind = 'mention' | 'clarify' | 'approval'

export interface RoomNeedsItem {
  /** Stable per room and item: `room:<room id>:<kind>:<id>`. */
  key: string
  kind: RoomNeedsKind
  tier: 'T0' | 'T1'
  roomId: string
  roomName: string
  /** One line: what is being asked. Never the approval command (RC-8). */
  question: string
  /** ms since epoch. */
  at: number
  /** The member who raised it, when known (mention/clarify/approval). */
  memberId: string
  /** What the primary action does: open the room, or open it to Deny an approval. */
  action: 'open_room' | 'deny_approval'
}

/** A room `@user` mention, as the caller extracted it from the log (no text is stored here). */
export interface RoomMention {
  roomId: string
  memberId: string
  agentName: string
  at: number
}

/**
 * Find room `@user` mentions in a page of events. A member message mentions the user when its
 * payload names a `user` target — the gateway sets `payload.mentions` (an array of actor refs) or
 * the boolean `payload.mention_user`. Defensive: an unrecognised shape yields no mention.
 */
export function roomMentionsOf(events: readonly RoomEventView[], roster: readonly RoomRosterMember[], agentNameOf: (memberId: string) => string): RoomMention[] {
  const out: RoomMention[] = []
  for (const e of events) {
    if (e.actor.kind !== 'member' || e.kind !== 'message.member') continue
    const payload = e.payload
    const mentions = Array.isArray(payload.mentions) ? payload.mentions : []
    const namesUser =
      payload.mention_user === true ||
      mentions.some((m) => {
        if (typeof m === 'string') return m === 'user' || m === '@user'
        const r = (m ?? {}) as Record<string, unknown>
        return r.kind === 'user' || r.id === 'user' || r.type === 'user'
      })
    if (!namesUser) continue
    out.push({ roomId: e.roomId, memberId: e.actor.id, agentName: agentNameOf(e.actor.id) || 'A member', at: e.createdAt * 1000 })
  }
  return out
}

export interface RoomNeedsInput {
  rooms: readonly RoomSummary[]
  rosterOf: (roomId: string) => readonly RoomRosterMember[]
  mentions?: readonly RoomMention[]
  /** Pending room clarifies, from `groups.state` (kind `clarify`). */
  clarifies?: readonly PendingRoomAction[]
  /** Pending room approvals, from `groups.state` (kind `approval`). */
  approvals?: readonly PendingRoomAction[]
}

function nameOf(roster: readonly RoomRosterMember[], memberId: string): string {
  const m = roster.find((x) => x.memberId === memberId)
  return m ? m.displayName || m.profile || m.memberId : ''
}

export function roomNeedsItems(input: RoomNeedsInput): RoomNeedsItem[] {
  const roomName = new Map(input.rooms.map((r) => [r.roomId, r.name || 'Room']))
  const items: RoomNeedsItem[] = []
  for (const m of input.mentions ?? []) {
    const roster = input.rosterOf(m.roomId)
    const who = m.agentName || nameOf(roster, m.memberId) || 'A member'
    items.push({
      key: `room:${m.roomId}:mention:${m.memberId}:${m.at}`,
      kind: 'mention',
      tier: 'T0',
      roomId: m.roomId,
      roomName: roomName.get(m.roomId) ?? 'Room',
      question: `${who} asked for you in ${roomName.get(m.roomId) ?? 'the room'}`,
      at: m.at,
      memberId: m.memberId,
      action: 'open_room'
    })
  }
  for (const c of input.clarifies ?? []) {
    const roster = input.rosterOf(c.roomId)
    const who = nameOf(roster, c.memberId)
    items.push({
      key: `room:${c.roomId}:clarify:${c.taskId || c.requestId}`,
      kind: 'clarify',
      tier: 'T0',
      roomId: c.roomId,
      roomName: roomName.get(c.roomId) ?? 'Room',
      question: who ? `${who} has a question in ${roomName.get(c.roomId) ?? 'the room'}` : `A question in ${roomName.get(c.roomId) ?? 'the room'}`,
      at: 0,
      memberId: c.memberId,
      action: 'open_room'
    })
  }
  for (const a of input.approvals ?? []) {
    const roster = input.rosterOf(a.roomId)
    const who = nameOf(roster, a.memberId)
    items.push({
      key: `room:${a.roomId}:approval:${a.taskId || a.requestId}`,
      kind: 'approval',
      tier: 'T1',
      roomId: a.roomId,
      roomName: roomName.get(a.roomId) ?? 'Room',
      // No command here on purpose: approval content is memory-only (RC-8).
      question: who ? `${who} needs approval in ${roomName.get(a.roomId) ?? 'the room'}` : `Approval needed in ${roomName.get(a.roomId) ?? 'the room'}`,
      at: 0,
      memberId: a.memberId,
      action: 'deny_approval'
    })
  }
  return items.sort((a, b) => a.at - b.at || a.key.localeCompare(b.key))
}

/** How many Needs-you items a room has open: the row's amber badge (spec B.2). */
export function roomWaitingCount(items: readonly RoomNeedsItem[], roomId: string): number {
  return items.filter((i) => i.roomId === roomId).length
}
