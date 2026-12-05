/**
 * Who spoke (HQ v2 chats spec Part B.2, Anton RC-7 / AC-RM2a).
 *
 * The speaker is found from the event's **server-owned** `actor.kind` and `actor.id`, looked up in
 * the room roster from `groups.state`. The phone never names a speaker from `actor.display_name`
 * or `actor.profile` alone (a member can set those), so a line whose display name says "Linus" but
 * whose id belongs to another member shows that other member. An `actor.id` not in the roster shows
 * a neutral face and "Unknown member". No message text is ever parsed to decide a speaker.
 */
import type { RoomEventView, RoomRosterMember } from './types'

/** How the transcript names one line's speaker. */
export interface SpeakerLine {
  /** The name to show. */
  name: string
  /** The roster member id, or '' when the speaker is not a member (the user, the room, unknown). */
  memberId: string
  /** False for a non-member line: no agent face is drawn from the roster. */
  isMember: boolean
  /** 'member' | 'user' | 'system' | 'unknown' — drives the neutral face / system styling. */
  role: 'member' | 'user' | 'system' | 'unknown'
}

const UNKNOWN_NAME = 'Unknown member'

/** Index a roster by the server-owned member id. */
export function rosterIndex(roster: readonly RoomRosterMember[]): Map<string, RoomRosterMember> {
  const out = new Map<string, RoomRosterMember>()
  for (const m of roster) if (m.memberId) out.set(m.memberId, m)
  return out
}

/**
 * Resolve one event's speaker. `roster` is `groups.state`'s roster; an event id not in it reads as
 * "Unknown member". A `user` actor is the human; a `gateway` / `system` actor is the room itself.
 */
export function speakerFor(event: Pick<RoomEventView, 'actor'>, roster: readonly RoomRosterMember[] | Map<string, RoomRosterMember>): SpeakerLine {
  const index = roster instanceof Map ? roster : rosterIndex(roster)
  const kind = event.actor.kind
  if (kind === 'user') return { name: 'You', memberId: '', isMember: false, role: 'user' }
  if (kind === 'gateway' || kind === 'system') return { name: 'Room', memberId: '', isMember: false, role: 'system' }
  const found = index.get(event.actor.id)
  if (!found) return { name: UNKNOWN_NAME, memberId: '', isMember: false, role: 'unknown' }
  return { name: found.displayName || found.profile || found.memberId, memberId: found.memberId, isMember: true, role: 'member' }
}

export const UNKNOWN_MEMBER_NAME = UNKNOWN_NAME

/** Up to `max` faces, then how many more (spec B.2: "up to 3, then +n"). */
export function stackedFaces(roster: readonly RoomRosterMember[], max = 3): { faces: RoomRosterMember[]; extra: number } {
  const unique: RoomRosterMember[] = []
  const seen = new Set<string>()
  for (const m of roster) {
    const key = m.memberId || m.profile
    if (!key || seen.has(key)) continue
    seen.add(key)
    unique.push(m)
  }
  return { faces: unique.slice(0, max), extra: Math.max(0, unique.length - max) }
}

/** "12 members" / "1 member" for the row meta. */
export function memberCountText(n: number): string {
  return `${n} ${n === 1 ? 'member' : 'members'}`
}

/** `<speaker>: <text>` for the Home row preview (spec B.2). Empty when there is nothing to show. */
export function latestLineFor(event: Pick<RoomEventView, 'actor' | 'payload'> | null, roster: readonly RoomRosterMember[]): string {
  if (!event) return ''
  const text = typeof event.payload.text === 'string' ? event.payload.text.trim() : ''
  if (!text) return ''
  const first = text.split('\n').find((l) => l.trim()) ?? ''
  const speaker = speakerFor(event, roster).name
  const cut = first.length > 120 ? `${first.slice(0, 119)}…` : first
  return `${speaker}: ${cut}`
}
