/**
 * What arrives over the wire for push (docs/protocol/push-relay.md, connector-push.md).
 *
 *  - The FCM data message is exactly `{v, b, e, p}` with string values (R4, SR-14). Anything else
 *    (an extra key, a notification block's title or body, a bad shape) is not ours and is dropped:
 *    no text from the relay is ever rendered (AC-39a).
 *  - `GET /api/plugins/hq/events/<e>` is the backend's own description of the event, fetched over
 *    device-authenticated TLS (SR-15). Only ids, kinds and counts: no content.
 *
 * Pure: no React Native imports.
 */
import { isChannelId, type ChannelId } from './channels'

export const BACKEND_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{21}$/
export const EVENT_ID_RE = /^[A-Za-z0-9_-]{8,64}$/

export interface PushHint {
  /** Relay backend id (random per enrolment). Never the hostname. */
  b: string
  e: string
  p: 0 | 1
}

const HINT_KEYS = ['b', 'e', 'p', 'v']

function obj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

/**
 * The relay's data map, wherever the OS layer put it. Only the four keys are accepted.
 *
 * Android (expo-notifications 58, RemoteMessageSerializer.toBundle): the background task and
 * the foreground `trigger.remoteMessage` both get the whole RemoteMessage
 * `{collapseKey, data, from, messageId, notification, priority, sentTime, ttl, ...}`, and its
 * `data` map carries one key the sender never set: `dataString`, which the serializer fills
 * with `data["body"]` (null for HQ, the relay sends no `body`). A6.1 root cause: the strict
 * key check counted that null `dataString` as a fifth key and dropped every real push as
 * "not ours". A null/absent `dataString` is now ignored; a string one is still the iOS-style
 * JSON map, and a sender that adds `body` (or anything else) is still refused.
 */
export function parseHint(raw: unknown): PushHint | null {
  let data = obj(raw)
  if (data && typeof data.dataString === 'string') {
    try {
      data = obj(JSON.parse(data.dataString))
    } catch {
      return null
    }
  } else if (data && obj(data.data) && !('v' in data)) {
    return parseHint(data.data)
  } else if (data && 'dataString' in data && data.dataString == null) {
    const rest: Record<string, unknown> = { ...data }
    delete rest.dataString
    data = rest
  }
  if (!data) return null
  const keys = Object.keys(data).sort()
  if (keys.length !== HINT_KEYS.length || keys.some((k, i) => k !== HINT_KEYS[i])) return null
  const { v, b, e, p } = data
  if (String(v) !== '1') return null
  if (typeof b !== 'string' || !BACKEND_ID_RE.test(b)) return null
  if (typeof e !== 'string' || !EVENT_ID_RE.test(e)) return null
  if (String(p) !== '0' && String(p) !== '1') return null
  return { b, e, p: String(p) === '1' ? 1 : 0 }
}

export type EventKind = 'approval' | 'sudo' | 'clarify' | 'needs_input' | 'question' | 'offer' | 'device_paired' | 'device_revoked' | 'test' | 'turn_failed' | 'turn_done' | 'brief' | 'board' | 'unknown'
const KINDS: ReadonlySet<string> = new Set(['approval', 'sudo', 'clarify', 'needs_input', 'question', 'offer', 'device_paired', 'device_revoked', 'test', 'turn_failed', 'turn_done', 'brief', 'board'])

export type EventTarget =
  | { type: 'session'; sessionId: string }
  | { type: 'task'; board: string; taskId: string }
  /** 1a: a card parked on a blocking question. Resolved only by answering it (no unblock). */
  | { type: 'question'; questionId: string; board: string; taskId: string }
  /** Offer cards (spec §8.1): the answer is a choice, not a resolve; no gate is touched. */
  | { type: 'offer'; offerId: string }
  | { type: 'device'; deviceId: string }
  | { type: 'brief'; briefId: string }
  | { type: 'none' }

export interface PushEvent {
  eventId: string
  kind: EventKind
  channel: ChannelId
  priority: 0 | 1
  /** Epoch seconds. */
  createdAt: number
  profile: string
  target: EventTarget
  state: 'open' | 'resolved' | 'info'
  silenced: boolean
  rolledUp: number
  /** Open decisions on this backend right now (the badge share of this backend, AC-42). */
  openDecisions: number | null
}

const ID = /^[A-Za-z0-9_:.-]{1,200}$/
const KANBAN_ID = /^[A-Za-z0-9_-]{1,64}$/
const PROFILE = /^[A-Za-z0-9_-]{0,64}$/

function target(raw: unknown): EventTarget {
  const t = obj(raw)
  if (t?.type === 'session' && typeof t.session_id === 'string' && ID.test(t.session_id)) return { type: 'session', sessionId: t.session_id }
  if (t?.type === 'task' && typeof t.task_id === 'string' && KANBAN_ID.test(t.task_id)) {
    const board = typeof t.board === 'string' && KANBAN_ID.test(t.board) ? t.board : ''
    return { type: 'task', board, taskId: t.task_id }
  }
  if (t?.type === 'question' && typeof t.question_id === 'string' && /^q_[A-Za-z0-9_-]{16,32}$/.test(t.question_id)) {
    const board = typeof t.board === 'string' && KANBAN_ID.test(t.board) ? t.board : ''
    const taskId = typeof t.task_id === 'string' && KANBAN_ID.test(t.task_id) ? t.task_id : ''
    return { type: 'question', questionId: t.question_id, board, taskId }
  }
  if (t?.type === 'offer' && typeof t.offer_id === 'string' && /^off_[A-Za-z0-9_-]{16}$/.test(t.offer_id)) {
    return { type: 'offer', offerId: t.offer_id }
  }
  if (t?.type === 'device' && typeof t.device_id === 'string' && ID.test(t.device_id)) return { type: 'device', deviceId: t.device_id }
  if (t?.type === 'brief' && typeof t.brief_id === 'string' && /^brf_[A-Za-z0-9_-]{16,32}$/.test(t.brief_id)) return { type: 'brief', briefId: t.brief_id }
  return { type: 'none' }
}

function count(v: unknown): number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? Math.min(v, 9999) : 0
}

/** Parse `GET events/<e>`. Returns null when the reply is not a v1 event for `eventId`. */
export function parseEvent(raw: unknown, eventId: string): PushEvent | null {
  const r = obj(raw)
  if (!r || r.v !== 1 || r.event_id !== eventId) return null
  const channel = r.channel
  if (!isChannelId(channel)) return null
  const kind = typeof r.kind === 'string' && KINDS.has(r.kind) ? (r.kind as EventKind) : 'unknown'
  const state = r.state === 'open' || r.state === 'resolved' ? r.state : 'info'
  const open = r.open_decisions
  return {
    eventId,
    kind,
    channel,
    priority: r.priority === 1 ? 1 : 0,
    createdAt: typeof r.created_at === 'number' && Number.isFinite(r.created_at) ? r.created_at : 0,
    profile: typeof r.profile === 'string' && PROFILE.test(r.profile) ? r.profile : '',
    target: target(r.target),
    state,
    silenced: r.silenced === true,
    rolledUp: count(r.rolled_up),
    openDecisions: typeof open === 'number' ? count(open) : null
  }
}

/** One open item of a backend's `GET inbox` (connector-push.md "Routes"). No prompt text. */
export interface RemoteItem {
  itemRef: string
  eventId: string | null
  kind: EventKind
  tier: 'T1' | 'T0' | 'O'
  source: 'session' | 'kanban' | 'question' | 'offer'
  profile: string
  /** Epoch ms. */
  at: number
  target: EventTarget
  /** Kanban card title (needs_input only). */
  title: string
  /**
   * 1a: the question payload the connector puts beside the item (`question` on a `question` kind).
   * Kept raw here; `src/decisions/questions.ts` parses it, so the push layer stays independent of
   * the decisions layer.
   */
  question?: unknown
  /** Offer cards: the offer payload beside an `offer` item; `src/offers/offer.ts` parses it. */
  offer?: unknown
}

export const MAX_INBOX_ITEMS = 200

export function parseInbox(raw: unknown): { relayBackendId: string | null; items: RemoteItem[] } | null {
  const r = obj(raw)
  if (!r || !Array.isArray(r.items)) return null
  const items: RemoteItem[] = []
  for (const it of r.items.slice(0, MAX_INBOX_ITEMS)) {
    const i = obj(it)
    if (!i || typeof i.item_ref !== 'string' || i.item_ref.length > 300) continue
    const kind = typeof i.kind === 'string' && KINDS.has(i.kind) ? (i.kind as EventKind) : 'unknown'
    const task = obj(i.task)
    const title = typeof task?.title === 'string' ? task.title.split('\n')[0].slice(0, 200) : ''
    items.push({
      itemRef: i.item_ref,
      eventId: typeof i.event_id === 'string' && EVENT_ID_RE.test(i.event_id) ? i.event_id : null,
      kind,
      tier: i.tier === 'T1' ? 'T1' : i.tier === 'O' ? 'O' : 'T0',
      source: i.source === 'kanban' ? 'kanban' : i.source === 'question' ? 'question' : i.source === 'offer' ? 'offer' : 'session',
      profile: typeof i.profile === 'string' && PROFILE.test(i.profile) ? i.profile : '',
      at: typeof i.opened_at === 'number' && Number.isFinite(i.opened_at) ? i.opened_at * 1000 : 0,
      target: target(i.target),
      title,
      ...(kind === 'question' ? { question: i.question } : {}),
      ...(kind === 'offer' ? { offer: i.offer } : {})
    })
  }
  const b = r.backend_id
  return { relayBackendId: typeof b === 'string' && BACKEND_ID_RE.test(b) ? b : null, items }
}
