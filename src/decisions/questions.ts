/**
 * 1a blocking questions (spec §4 on company-repo PR #243; connector `routes_questions.py`).
 * Pure: no React Native imports, so the shapes, the bound rules and the two-call answer flow are
 * unit-tested.
 *
 * What a question is, from the app's side:
 *  - A worker parked its card on a human question (through `kanban_schedule`). It never expires
 *    and there is no countdown (spec §2, §4), so nothing here draws an age limit.
 *  - The answer is a **stored option** or, when the worker allows it, a **fact** of at most 280
 *    characters. Anything longer is a note: the connector stores it but never injects it, so the
 *    app does not offer it as an answer.
 *  - Every answer is **unsigned** in 1a: `verified=false` and the label `answered via HQ
 *    (unsigned, pre-1-sec)`. It is never shown as a verified human approval (Anton A1-1), and it
 *    never satisfies an approval gate (A1-2) — the app has no approve button on this screen.
 *  - The only resolve path is `POST questions/<id>/answer` after a decision record (AC-26, A1-3).
 */
import type { DeviceClient } from '../backends/client'
import { QUESTION_ID } from '../backends/client'

export const MAX_QUESTIONS = 200
export const MAX_QUESTION_TEXT = 4000
export const MAX_OPTION_TEXT = 500
export const MAX_OPTIONS = 20
/** The connector's fact bound (P1-3): longer answers are stored as a note, never injected. */
export const MAX_FACT = 280
/** The app's free-text cap when the worker allows a fact answer. */
export const MAX_FACT_INPUT = MAX_FACT

export const UNSIGNED_COPY = 'answered via HQ (unsigned, pre-1-sec)'

export type QuestionType = 'blocking' | 'advisory'

export interface OpenQuestion {
  id: string
  board: string
  taskId: string
  /** The asking worker's profile (the assignee), never whatever the phone claims. */
  profile: string
  agent: string
  category: string
  type: QuestionType
  blockingReason: string | null
  question: string
  options: string[]
  recommended: string | null
  /** Epoch ms, for age and ordering (the connector sends seconds). */
  at: number
  /** A fact answer is offered only when the worker allows one and gave no options. */
  allowFact: boolean
  /** The card's title, when the connector sent it (context line only). */
  taskTitle: string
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

/** One question from either `GET questions/<id>` (`{question: {...}}`) or a list row. */
export function parseQuestion(raw: unknown): OpenQuestion | null {
  const r = obj(raw)
  if (!r) return null
  const inner = obj(r.question)
  const q = inner && typeof inner.question_id === 'string' ? inner : r
  const id = typeof q.question_id === 'string' ? q.question_id : ''
  if (!QUESTION_ID.test(id)) return null
  const question = text(q.question, MAX_QUESTION_TEXT)
  if (!question) return null
  const rawOptions = Array.isArray(q.options) ? q.options.slice(0, MAX_OPTIONS) : []
  const options = rawOptions.map((o) => text(o, MAX_OPTION_TEXT)).filter(Boolean)
  const rec = typeof q.recommended === 'string' ? text(q.recommended, MAX_OPTION_TEXT) : ''
  const type: QuestionType = q.type === 'blocking' ? 'blocking' : 'advisory'
  const board = typeof q.board === 'string' && ID.test(q.board) ? q.board : 'default'
  const taskId = typeof q.task_id === 'string' && ID.test(q.task_id) ? q.task_id : ''
  const profile = typeof q.profile === 'string' && PROFILE.test(q.profile) ? q.profile : ''
  return {
    id,
    board,
    taskId,
    profile,
    agent: typeof q.agent === 'string' && PROFILE.test(q.agent) ? q.agent : profile,
    category: typeof q.category === 'string' ? text(q.category, 40) : '',
    type,
    blockingReason: typeof q.blocking_reason === 'string' ? text(q.blocking_reason, 500) || null : null,
    question,
    options,
    // A recommendation that names no stored option is dropped, never re-worded.
    recommended: rec && options.includes(rec) ? rec : null,
    at: seconds(q.parked_at) || seconds(q.created_at),
    // Only a question with no options can take a fact, and only if the worker allowed one.
    allowFact: options.length === 0 && q.allow_fact === true,
    taskTitle: typeof q.task_title === 'string' ? text(q.task_title, 200) : ''
  }
}

/** `GET questions` (`{questions: [...], label, verified}`) → the open rows, newest last. */
export function parseQuestionList(raw: unknown): OpenQuestion[] {
  const r = obj(raw)
  if (!r || !Array.isArray(r.questions)) return []
  const out: OpenQuestion[] = []
  for (const item of r.questions.slice(0, MAX_QUESTIONS)) {
    const q = parseQuestion(item)
    if (q && !out.some((x) => x.id === q.id)) out.push(q)
  }
  return out
}

/** The inbox model's key for a question (`question:<id>`), also the decision screen's key. */
export function questionKey(id: string): string {
  return `question:${id}`
}

/** A decision `client_ref`: unique per tap, url-safe, 8..64 characters (the connector's shape). */
export function clientRef(questionId: string, seq: number): string {
  const tail = questionId.replace(/^q_/, '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32)
  return `appq-${tail}-${String(Math.max(1, Math.floor(seq))).padStart(4, '0')}`
}

/** AC-26: the record the app writes *before* delivering, so a tap is auditable on its own. */
export function decisionBody(q: OpenQuestion, chosen: string, ref: string): Record<string, unknown> {
  return {
    client_ref: ref,
    item_kind: 'question',
    item_ref: questionKey(q.id),
    profile: q.profile,
    question_snapshot: q.question,
    options_snapshot: q.options,
    recommended: q.recommended,
    chosen
  }
}

/** P1-3: an option, or a fact of at most 280 characters. Nothing else is deliverable. */
export function answerBody(chosen: string, decisionId: string): Record<string, unknown> | null {
  const answer = chosen.trim()
  if (!answer) return null
  return { decision_id: decisionId, answer, answer_kind: 'option' }
}

/**
 * Is `chosen` an answer this question can deliver? A stored option always; a fact only against a
 * question with no options that allows one, within the 280-character bound.
 */
export function validatedAnswer(q: OpenQuestion, chosen: string): { kind: 'option' | 'fact'; text: string } | null {
  const answer = chosen.trim()
  if (!answer) return null
  if (q.options.includes(answer)) return { kind: 'option', text: answer }
  if (q.options.length) return null
  if (!q.allowFact || answer.length > MAX_FACT) return null
  return { kind: 'fact', text: answer }
}

export type DeliverResult =
  | { status: 'delivered'; commentPosted: boolean; unblocked: boolean }
  | { status: 'superseded' }
  | { status: 'offline' }
  | { status: 'failed'; error: string }

/** The client calls this flow makes; a real `DeviceClient` satisfies it. */
export type AnswerTransport = Pick<DeviceClient, 'recordDecision' | 'answerQuestion' | 'question'>

function errorCode(error: unknown): { status: number; code: string } {
  const e = error as { status?: unknown; code?: unknown } | null
  return {
    status: typeof e?.status === 'number' ? e.status : 0,
    code: typeof e?.code === 'string' ? e.code : ''
  }
}

/**
 * Record the decision, then deliver the answer. The record comes first (AC-26) and a failed
 * delivery keeps it, so Retry is safe: the connector's `answer` is write-once and idempotent.
 */
export async function deliverAnswer(
  transport: AnswerTransport,
  q: OpenQuestion,
  chosen: string,
  ref: string
): Promise<DeliverResult> {
  const valid = validatedAnswer(q, chosen)
  if (!valid) return { status: 'failed', error: 'That answer is not one this question can take.' }
  let decisionId = ''
  try {
    const rec = await transport.recordDecision(decisionBody(q, valid.text, ref)) as { decision_id?: unknown } | null
    decisionId = typeof rec?.decision_id === 'string' ? rec.decision_id : ''
  } catch (error) {
    const { status } = errorCode(error)
    return status === 0 ? { status: 'offline' } : { status: 'failed', error: 'The decision was not recorded. Nothing was sent.' }
  }
  if (!decisionId) return { status: 'failed', error: 'The decision was not recorded. Nothing was sent.' }
  const body = answerBody(valid.text, decisionId)
  if (!body) return { status: 'failed', error: 'That answer is empty.' }
  body.answer_kind = valid.kind
  try {
    const res = await transport.answerQuestion(q.id, body) as
      | { comment_posted?: unknown; unblocked?: unknown }
      | null
    return { status: 'delivered', commentPosted: res?.comment_posted !== false, unblocked: res?.unblocked !== false }
  } catch (error) {
    const { status, code } = errorCode(error)
    if (status === 409 && (code === 'already_answered' || code === 'not_open')) return { status: 'superseded' }
    if (status === 0) return { status: 'offline' }
    return { status: 'failed', error: 'Your answer was not delivered. Retry sends it again.' }
  }
}

export const OFFLINE_QUESTION = "You're offline — questions need a connection."
