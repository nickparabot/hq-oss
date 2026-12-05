/**
 * D9: what's waiting inside one project (HQ v2 chats spec C.6 "Waiting in this project", P-7).
 *
 * A COPY of Home's Needs you, never a move: Home lists every item whatever its project (C-3,
 * AC-P14), and this module is not imported by Needs you. Items keep Home's tier order (AC-21 to
 * AC-23a) because they are built by the same `buildInbox`.
 */
import type { HeldRequest } from '../chat/requests'
import { buildInbox, type InboxView } from '../decisions/inbox'
import type { Snooze } from '../decisions/local'

/**
 * The open requests whose session is one of `storedIds` (the project's member chats, by stored
 * id). A request carries the LIVE session id; `liveToStored` maps it to the stored one.
 */
export function projectWaiting(input: {
  requests: readonly HeldRequest[]
  liveToStored: ReadonlyMap<string, string>
  storedIds: ReadonlySet<string>
  titles: ReadonlyMap<string, string>
  snoozes: Record<string, Snooze>
  now: number
}): InboxView {
  const mine = input.requests.filter((r) => input.storedIds.has(input.liveToStored.get(r.sessionId) ?? r.sessionId))
  return buildInbox({ requests: mine, kanban: [], sessionTitles: input.titles, snoozes: input.snoozes, now: input.now })
}
