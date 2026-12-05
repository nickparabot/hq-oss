/**
 * Room media is text only (HQ v2 chats spec Part B.2, HQ-RS-5; Anton RC-9 / AC-RM9).
 *
 * A hosted room event's payload can carry an attachment reference (a path, a `MEDIA:` tag, an
 * `attachments` array). The phone must not turn any of it into a link, a preview or a media
 * request: the room transcript renders the message text as plain text and nothing else.
 *
 * `roomLineText` is the only place a room event's body is read. It never returns a URL, a media
 * source or a file reference — a `MEDIA:` tag stays in the text, as characters, and
 * `roomMediaRefs` is always empty, so no caller can build a media request from it.
 */
import type { RoomEventView } from './types'

export interface RoomLineBody {
  /** The message text, verbatim (plain text; never a link target). */
  text: string
  /** True when the event mentioned media at all. Shown as a quiet note, never fetched. */
  hasMediaRef: boolean
}

const MEDIA_TAG = /(^|\s)MEDIA:\s*\S+/i
const PATHLIKE = /(^|\s)(file|attachment)s?:\/\/\S+/i

function textOf(payload: Record<string, unknown>): string {
  const t = payload.text
  if (typeof t == 'string') return t
  const d = payload.delta
  return typeof d == 'string' ? d : ''
}

/** The transcript body for a room event: text only (AC-RM9). */
export function roomLineText(event: Pick<RoomEventView, 'payload'>): RoomLineBody {
  const text = textOf(event.payload)
  const refs = Array.isArray(event.payload.attachments) && event.payload.attachments.length > 0
  return { text, hasMediaRef: refs || MEDIA_TAG.test(text) || PATHLIKE.test(text) }
}

/**
 * The media sources a room event would need fetched. Always empty: a room event is text only, so
 * there is no path from a room payload to a media request (AC-RM9).
 */
export function roomMediaRefs(_event: Pick<RoomEventView, 'payload'>): [] {
  return []
}