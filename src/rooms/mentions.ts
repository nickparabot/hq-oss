/**
 * Room mentions (HQ v2 chats spec Part B.2): the composer's `@` picker inside a room is limited to
 * that room's **members**, plus the two broadcast handles `@all` and `@everyone`. Unlike B1 (which
 * spans every paired backend), a room mention names a member of this room only.
 *
 * Pure: the roster is `groups.state`'s, already parsed.
 */
import { slug } from '../chat/mentions'
import type { RoomRosterMember } from './types'

export interface RoomMentionCandidate {
  /** Visible handle without `@`. */
  handle: string
  /** The member id this resolves to, or '' for the broadcast handles. */
  memberId: string
  profile: string
  title: string
  /** 'all' / 'everyone' for the broadcast handles. */
  broadcast?: 'all' | 'everyone'
}

export const ROOM_BROADCAST_HANDLES = ['all', 'everyone'] as const

/**
 * The room's mention roster: each member (handle from the title slug, then the profile, then the
 * member id) followed by `@all` and `@everyone`. Same-handle members get a number, so every handle
 * is unique and `@all`/`@everyone` can never collide with a member.
 */
export function roomMentionRoster(roster: readonly RoomRosterMember[]): RoomMentionCandidate[] {
  const rows: RoomMentionCandidate[] = []
  const used = new Set<string>(ROOM_BROADCAST_HANDLES)
  for (const m of roster) {
    if (!m.memberId) continue
    const title = m.displayName || m.profile || m.memberId
    const base = slug(title) || slug(m.profile) || slug(m.memberId) || 'member'
    let handle = base
    let n = 2
    while (used.has(handle)) {
      handle = `${base}-${n}`
      n += 1
    }
    used.add(handle)
    rows.push({ handle, memberId: m.memberId, profile: m.profile, title })
  }
  for (const b of ROOM_BROADCAST_HANDLES) rows.push({ handle: b, memberId: '', profile: '', title: b === 'all' ? 'All members' : 'Everyone', broadcast: b })
  return rows
}

/** What the composer offers after `@` in a room. Empty typed = the members, then the broadcasts. */
export function filterRoomMentions(roster: readonly RoomMentionCandidate[], typed: string, limit = 8): RoomMentionCandidate[] {
  const q = slug(typed)
  if (!q) return roster.slice(0, limit)
  const exact = roster.filter((c) => c.handle === q)
  const prefix = roster.filter((c) => !exact.includes(c) && c.handle.startsWith(q))
  return [...exact, ...prefix].slice(0, limit)
}

/** The `groups.send` payload for a plain room message. Mentions are carried as their handles. */
export function roomSendPayload(text: string, mentionedMemberIds: readonly string[] = [], broadcast: 'all' | 'everyone' | null = null): Record<string, unknown> {
  const payload: Record<string, unknown> = { text }
  const mentions = [...new Set(mentionedMemberIds.filter(Boolean))]
  if (mentions.length) payload.mentions = mentions.map((id) => ({ kind: 'member', id }))
  if (broadcast) payload.broadcast = broadcast
  return payload
}
