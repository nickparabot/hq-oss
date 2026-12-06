/**
 * Offer cards (spec `product/deliverables/2026-11-12-hq-offer-card-spec.md`, connector
 * `routes_offers.py`). Pure: no React Native imports, so the shapes, the closed action vocabulary,
 * the group fold rules and the two-call answer flow are unit-tested.
 *
 * What an offer is, from the app's side:
 *  - An agent says "nothing is waiting, but here is work I could do". It is **not** a `needs_input`
 *    card and **not** an ask: it has its own item kind (`offer`), its own tier (`O`) and its own
 *    group in Needs you (spec O-1, O-2).
 *  - Its answers are closed: `accept | decline | snooze` (spec O-4). Accept starts work; it approves
 *    nothing and skips no gate (O-13). There is deliberately no button here that merges, deploys,
 *    publishes or spends — and no such code path exists to reach one.
 *  - Accept commits to a **card and a run**, never a session (O-3): the connector does the one
 *    board write; the app only sends the choice.
 *  - Every answer writes a decision record **first** (`item_kind = "offer"`), then delivers it
 *    through `POST /offers/<id>/answer` (AC-OF-13). A record mismatch delivers nothing.
 *  - TTL is 72 h, derived at read, silent: an expired offer is simply not listed (AC-OF-8/19).
 */
import type { DeviceClient } from '../backends/client'
import { OFFER_ID } from '../backends/client'

/** The connector's field bounds (offers.py: MAX_ASK / MAX_WHY). */
export const MAX_ASK = 140
export const MAX_WHY = 200
export const MAX_CARD_TITLE = 120
/** The optional decline note (spec §3.2). */
export const MAX_NOTE = 140
export const MAX_OFFERS = 50

export type OfferTrigger = 'quiet_card' | 'follow_up'
export type OfferAction = 'start_card' | 'create_card'
export type OfferState = 'open' | 'snoozed' | 'accepted' | 'declined' | 'expired' | 'withdrawn' | 'failed'

/** The four one-tap decline reasons and their suppression scope (spec §3.2, O-5). */
export type DeclineReason = 'not_now' | 'wrong_approach' | 'already_done' | 'never'

export interface Evidence {
  type: string
  ref: string
  label: string
}

export interface Offer {
  id: string
  profile: string
  /** `agent` (class b) | `connector` (class a). */
  offerSource: string
  trigger: OfferTrigger
  evidence: Evidence
  ask: string
  why: string
  action: OfferAction
  /** `start_card` only. */
  cardBoard: string
  cardTaskId: string
  /** `create_card` only. */
  cardTitle: string
  /** Epoch ms, for age and ordering (the connector sends seconds). */
  createdAt: number
  expiresAt: number
  state: OfferState
  /** The exact line Accept will take, rendered verbatim (spec §3.1). */
  actionLine: string
  snoozeCount: number
  /** Epoch ms while snoozed, else null. */
  snoozedUntil: number | null
}

const ID = /^[A-Za-z0-9_-]{1,64}$/
const PROFILE = /^[a-z0-9][a-z0-9_-]{0,63}$/

function obj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

function text(v: unknown, max: number): string {
  return typeof v === 'string' ? v.replace(/\r\n?/g, '\n').trim().slice(0, max) : ''
}

function seconds(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v * 1000) : 0
}

function oneLine(v: unknown, max: number): string {
  return text(v, max).split('\n').find((l) => l.trim())?.trim().slice(0, max) ?? ''
}

/** One offer, from `GET offers/<id>` (`{offer: {...}}`), a list row, or an inbox item's `offer`. */
export function parseOffer(raw: unknown): Offer | null {
  const r = obj(raw)
  if (!r) return null
  const inner = obj(r.offer)
  const o = inner && typeof inner.id === 'string' ? inner : r
  const id = typeof o.id === 'string' ? o.id : ''
  if (!OFFER_ID.test(id)) return null
  const ask = oneLine(o.ask, MAX_ASK)
  if (!ask) return null
  const action: OfferAction = o.action === 'start_card' ? 'start_card' : 'create_card'
  const ev = obj(o.evidence) ?? {}
  const card = obj(o.card) ?? {}
  const state = typeof o.state === 'string' ? (o.state as OfferState) : 'open'
  return {
    id,
    profile: typeof o.profile === 'string' && PROFILE.test(o.profile) ? o.profile : '',
    offerSource: o.offer_source === 'connector' ? 'connector' : 'agent',
    trigger: o.trigger === 'quiet_card' ? 'quiet_card' : 'follow_up',
    evidence: {
      type: text(ev.type, 40),
      ref: text(ev.ref, 200),
      label: oneLine(ev.label, 120)
    },
    ask,
    why: oneLine(o.why, MAX_WHY),
    action,
    cardBoard: typeof card.board === 'string' && ID.test(card.board) ? card.board : '',
    cardTaskId: typeof card.task_id === 'string' && ID.test(card.task_id) ? card.task_id : '',
    cardTitle: oneLine(o.card_title, MAX_CARD_TITLE),
    createdAt: seconds(o.created_at),
    expiresAt: seconds(o.expires_at),
    state: ['open', 'snoozed', 'accepted', 'declined', 'expired', 'withdrawn', 'failed'].includes(state) ? state : 'open',
    actionLine: text(o.action_line, 120) || defaultActionLine(action, card.board, card.task_id),
    snoozeCount: typeof o.snooze_count === 'number' && Number.isFinite(o.snooze_count) ? Math.max(0, Math.floor(o.snooze_count)) : 0,
    snoozedUntil: typeof o.snoozed_until === 'number' && Number.isFinite(o.snoozed_until) ? Math.round(o.snoozed_until * 1000) : null
  }
}

/** The fixed line, mirrored from the connector so a payload without one still renders (spec §3.1). */
export function defaultActionLine(action: OfferAction, board: unknown, taskId: unknown): string {
  if (action === 'start_card') {
    const b = typeof board === 'string' && ID.test(board) ? board : 'board'
    const t = typeof taskId === 'string' && ID.test(taskId) ? taskId : ''
    return `Accept: start ${b}${t ? ` · ${t}` : ''} now`
  }
  return 'Accept: create a card and start it'
}

/** `GET offers` (`{offers: [...], counts, enabled}`) → the open rows, newest last. */
export function parseOfferList(raw: unknown): { offers: Offer[]; enabled: boolean } {
  const r = obj(raw)
  if (!r || !Array.isArray(r.offers)) return { offers: [], enabled: true }
  const out: Offer[] = []
  for (const item of r.offers.slice(0, MAX_OFFERS)) {
    const o = parseOffer(item)
    if (o && !out.some((x) => x.id === o.id)) out.push(o)
  }
  return { offers: out, enabled: r.enabled !== false }
}

/** The inbox model's key for an offer (`offer:<id>`), also the decision screen's key. */
export function offerKey(id: string): string {
  return `offer:${id}`
}

/**
 * The evidence line under the why (spec §5): "Board · muchiround · t_4f21" for a card,
 * "Brief · Daily 2026-11-12" for a brief. Never invents a ref the payload did not carry.
 */
export function evidenceLine(o: Pick<Offer, 'evidence'>): string {
  const kind = o.evidence.type === 'task' ? 'Board' : o.evidence.type === 'brief' ? 'Brief' : ''
  const parts = [kind, o.evidence.label].filter(Boolean)
  return parts.join(' · ')
}

/** The four decline chips, in the order the sheet draws them (spec §3.2). */
export function declineReasons(profileName: string): { key: DeclineReason; label: string; explain: string }[] {
  const who = profileName || 'the agent'
  return [
    { key: 'not_now', label: 'Not now', explain: 'Hides this offer for 14 days' },
    { key: 'wrong_approach', label: 'Wrong approach', explain: `Hides it for 14 days and tells ${who} why` },
    { key: 'already_done', label: 'Already done', explain: 'Closes this offer for good' },
    { key: 'never', label: "Don't offer this again", explain: 'Never offer this again' }
  ]
}

/** The wire `chosen` value for an answer (must match the connector's own, routes_offers.py). */
export function chosenValue(choice: 'accept' | 'decline' | 'snooze', reason?: DeclineReason | null, snooze?: 1 | 2 | null): string {
  if (choice === 'accept') return 'accept'
  if (choice === 'decline') return `decline:${reason ?? ''}`
  return `snooze:${snooze ?? ''}`
}

/** A decision `client_ref`: unique per tap, url-safe, 8..64 characters (the connector's shape). */
export function clientRef(offerId: string, seq: number): string {
  const tail = offerId.replace(/^off_/, '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32)
  return `appo-${tail}-${String(Math.max(1, Math.floor(seq))).padStart(4, '0')}`
}

/**
 * AC-OF-13: the record the app writes *before* delivering, so a tap is auditable on its own. The
 * snapshot is what the human saw; `offer_source` and `evidence_ref` ride inside it (no new
 * decision columns, spec §5).
 */
export function offerDecisionBody(o: Offer, chosen: string, ref: string, note = ''): Record<string, unknown> {
  return {
    client_ref: ref,
    item_kind: 'offer',
    item_ref: offerKey(o.id),
    profile: o.profile,
    question_snapshot: JSON.stringify({ ask: o.ask, why: o.why, action_line: o.actionLine, offer_source: o.offerSource, evidence_ref: o.evidence.ref }),
    options_snapshot: ['accept', 'decline', 'snooze'],
    chosen,
    ...(note.trim() ? { free_text: note.trim().slice(0, MAX_NOTE) } : {})
  }
}

/** The delivery body the connector's answer route validates (routes_offers.py). */
export function answerBody(choice: 'accept' | 'decline' | 'snooze', decisionId: string, opts: { reason?: DeclineReason; note?: string; snooze?: 1 | 2 } = {}): Record<string, unknown> {
  const body: Record<string, unknown> = { decision_id: decisionId, choice }
  if (choice === 'decline') {
    body.reason = opts.reason ?? 'not_now'
    if (opts.note?.trim()) body.note = opts.note.trim().slice(0, MAX_NOTE)
  }
  if (choice === 'snooze') body.snooze = opts.snooze ?? 1
  return body
}

export type OfferDeliverResult =
  | { status: 'delivered'; cardId: string | null; snoozedUntil: number | null }
  | { status: 'superseded'; reason: string }
  | { status: 'expired' }
  | { status: 'offline' }
  | { status: 'failed'; error: string }

/** The client calls this flow makes; a real `DeviceClient` satisfies it. */
export type OfferTransport = Pick<DeviceClient, 'recordDecision' | 'answerOffer'>

function errorCode(error: unknown): { status: number; code: string } {
  const e = error as { status?: unknown; code?: unknown } | null
  return {
    status: typeof e?.status === 'number' ? e.status : 0,
    code: typeof e?.code === 'string' ? e.code : ''
  }
}

/**
 * Record the decision, then deliver the answer. The record comes first (AC-OF-13) and a failed
 * delivery keeps it, so Retry is safe: the connector's answer is write-once and idempotent on the
 * decision id.
 */
export async function deliverOfferAnswer(
  transport: OfferTransport,
  o: Offer,
  choice: 'accept' | 'decline' | 'snooze',
  ref: string,
  opts: { reason?: DeclineReason; note?: string; snooze?: 1 | 2 } = {}
): Promise<OfferDeliverResult> {
  if (choice === 'snooze' && o.snoozeCount >= 2) return { status: 'failed', error: 'This offer has been snoozed twice. Accept or decline it.' }
  const chosen = chosenValue(choice, opts.reason, opts.snooze)
  let decisionId = ''
  try {
    const rec = (await transport.recordDecision(offerDecisionBody(o, chosen, ref, opts.note))) as { decision_id?: unknown } | null
    decisionId = typeof rec?.decision_id === 'string' ? rec.decision_id : ''
  } catch (error) {
    const { status } = errorCode(error)
    return status === 0 ? { status: 'offline' } : { status: 'failed', error: 'The decision was not recorded. Nothing was sent.' }
  }
  if (!decisionId) return { status: 'failed', error: 'The decision was not recorded. Nothing was sent.' }
  try {
    const res = (await transport.answerOffer(o.id, answerBody(choice, decisionId, opts))) as
      | { card_id?: unknown; snoozed_until?: unknown }
      | null
    return {
      status: 'delivered',
      cardId: typeof res?.card_id === 'string' ? res.card_id : null,
      snoozedUntil: typeof res?.snoozed_until === 'number' ? Math.round(res.snoozed_until * 1000) : null
    }
  } catch (error) {
    const { status, code } = errorCode(error)
    if (status === 409 && (code === 'already_answered' || code === 'not_open' || code === 'superseded' || code === 'decision_mismatch' || code === 'snooze_limit')) {
      return { status: 'superseded', reason: code }
    }
    if (status === 410 || code === 'expired') return { status: 'expired' }
    if (status === 0) return { status: 'offline' }
    return { status: 'failed', error: 'Your answer was not delivered. Retry sends it again.' }
  }
}

/**
 * The group's progressive disclosure (spec §2.2, AC-OF-2/3): absent at 0, expanded at 1–3, one
 * collapsed row above that. Nothing here counts an offer in the badge or the T1 count.
 */
export function offerGroupFold(open: number): 'absent' | 'expanded' | 'collapsed' {
  if (open <= 0) return 'absent'
  return open <= 3 ? 'expanded' : 'collapsed'
}

export const OFFLINE_OFFER = "You're offline — offers need a connection."
