/**
 * App wiring for decisions (React Native only; the rules live in the pure modules beside this
 * file): device-local snooze and approval log, the Kanban needs_input cache of the foreground
 * backend, and the Class 3 signer for the approve gate.
 */
import * as SecureStore from 'expo-secure-store'
import { useSyncExternalStore } from 'react'

import { clientFor, deviceKeys, onBackendWiped } from '../backends'
import type { BackendRecord } from '../backends/store'
import { aliasFor, keyErrorCode } from '../pairing/key-api'
import type { RequestCenter } from '../chat/requests'
import { approveOnce, type ApproveContext, type ApproveResult } from './approve'
import { answerNeedsInput, listNeedsInput, type KanbanAnswerProgress, type KanbanAnswerResult, type NeedsInputItem } from './kanban'
import { deliverAnswer, OFFLINE_QUESTION, parseQuestionList, type DeliverResult, type OpenQuestion } from './questions'
import { clientRef, deliverOfferAnswer, OFFLINE_OFFER, parseOfferList, type DeclineReason, type Offer, type OfferDeliverResult } from '../offers/offer'
import { ApprovalLog, SnoozeBook, type Snooze } from './local'
import { contentCache } from '../storage/content'

export const snoozeBook = new SnoozeBook(SecureStore)
export const approvalLog = new ApprovalLog(SecureStore)

// ------------------------------------------------------------------ small observable store

interface DecisionsState {
  backendId: string | null
  kanban: NeedsInputItem[]
  /** 1a: the foreground backend's open blocking questions (Inbox + the decision screen). */
  questions: OpenQuestion[]
  questionsError: string | null
  /** Offer cards (spec §8.1): the open and snoozed offers for the foreground backend. */
  offers: Offer[]
  offersError: string | null
  kanbanError: string | null
  kanbanLoading: boolean
  /** AC-57: epoch ms of the offline copy shown (the backend couldn't be reached), else null. */
  kanbanStaleAt: number | null
  /** key → last failure (Retry), for Kanban answers. */
  kanbanFailed: Record<string, string>
  snoozes: Record<string, Snooze>
  approvals: number[]
  /** Backends whose approval key was invalidated (enrolment changed, AC-23b). */
  invalidated: string[]
}

let state: DecisionsState = { backendId: null, kanban: [], questions: [], questionsError: null, offers: [], offersError: null, kanbanError: null, kanbanLoading: false, kanbanStaleAt: null, kanbanFailed: {}, snoozes: {}, approvals: [], invalidated: [] }
const listeners = new Set<() => void>()
const progress = new Map<string, KanbanAnswerProgress>()

function set(patch: Partial<DecisionsState>): void {
  state = { ...state, ...patch }
  for (const fn of listeners) fn()
}

// A7 isolation: the Kanban items cached here belong to one backend; forgetting or a confirmed
// revoke of that backend drops them (and their Retry progress). Other backends are untouched.
onBackendWiped((id) => {
  if (state.invalidated.includes(id)) set({ invalidated: state.invalidated.filter((x) => x !== id) })
  if (state.backendId !== id) return
  progress.clear()
  set({ backendId: null, kanban: [], questions: [], questionsError: null, offers: [], offersError: null, kanbanFailed: {}, kanbanError: null, kanbanLoading: false, kanbanStaleAt: null })
})

/** AC-57: what an offline answer says. Nothing is queued. */
export const OFFLINE_DECISION = "You're offline — decisions need a connection."
const KANBAN_CACHE = 'inbox.kanban'

export function useDecisions(): DecisionsState {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    () => state
  )
}

export function decisionsState(): DecisionsState {
  return state
}

/** Load the device-local state once (snoozes, approval log). */
export async function loadLocal(now = Date.now()): Promise<void> {
  const [snoozes, approvals] = await Promise.all([snoozeBook.load(now).catch(() => ({})), approvalLog.load().catch(() => [] as number[])])
  set({ snoozes: { ...snoozes }, approvals: [...approvals] })
}

export async function snooze(key: string, version: string, until: number): Promise<void> {
  const now = Date.now()
  await snoozeBook.snooze(key, version, until, now)
  set({ snoozes: { ...(await snoozeBook.load(now)) } })
}

export async function unsnooze(key: string): Promise<void> {
  const now = Date.now()
  await snoozeBook.unsnooze(key, now)
  set({ snoozes: { ...(await snoozeBook.load(now)) } })
}

// ------------------------------------------------------------------ Kanban needs_input

export async function refreshKanban(record: BackendRecord): Promise<void> {
  if (state.backendId !== record.id) set({ backendId: record.id, kanban: [], questions: [], questionsError: null, offers: [], offersError: null, kanbanFailed: {}, kanbanError: null, kanbanStaleAt: null })
  set({ kanbanLoading: true })
  try {
    const items = await listNeedsInput(clientFor(record))
    if (state.backendId === record.id) set({ kanban: items, kanbanError: null, kanbanLoading: false, kanbanStaleAt: null })
    void contentCache.set(record.id, KANBAN_CACHE, { at: Date.now(), items }).catch(() => undefined)
  } catch (error) {
    const status = (error as { status?: unknown } | null)?.status
    if (status === 404) {
      if (state.backendId === record.id) set({ kanbanError: 'Kanban is not enabled on this backend.', kanbanLoading: false })
      return
    }
    // AC-57: unreachable → the last read, marked stale with its age.
    const cached = await contentCache.get<{ at?: unknown; items?: unknown }>(record.id, KANBAN_CACHE).catch(() => null)
    if (state.backendId !== record.id) return
    if (cached && typeof cached.at === 'number' && Array.isArray(cached.items)) {
      set({ kanban: (state.kanbanStaleAt !== null || !state.kanban.length ? (cached.items as NeedsInputItem[]) : state.kanban), kanbanStaleAt: cached.at, kanbanError: null, kanbanLoading: false })
    } else set({ kanbanError: "Couldn't load Kanban cards. Pull to retry.", kanbanLoading: false })
  }
}

export function kanbanKey(item: Pick<NeedsInputItem, 'board' | 'taskId'>): string {
  return `kanban:${item.board}:${item.taskId}`
}

/** AC-25: comment then unblock; Retry resumes after the step that already worked. */
export async function answerKanban(record: BackendRecord, item: NeedsInputItem, answer: string): Promise<KanbanAnswerResult> {
  const key = kanbanKey(item)
  // AC-57: an offline copy is never answered, and nothing is queued for later.
  if (state.kanbanStaleAt !== null && state.backendId === record.id) return { status: 'failed', step: 'check', error: OFFLINE_DECISION }
  const p = progress.get(key) ?? { commented: false }
  progress.set(key, p)
  const result = await answerNeedsInput(clientFor(record), item, answer, record.label || record.name || 'HQ phone', p)
  if (result.status === 'failed') {
    set({ kanbanFailed: { ...state.kanbanFailed, [key]: result.error } })
    return result
  }
  progress.delete(key)
  const failed = { ...state.kanbanFailed }
  delete failed[key]
  set({ kanban: state.kanban.filter((k) => kanbanKey(k) !== key), kanbanFailed: failed })
  return result
}

/** A Kanban answer whose comment already went through: Retry must only unblock. */
export function kanbanCommented(item: Pick<NeedsInputItem, 'board' | 'taskId'>): boolean {
  return progress.get(kanbanKey(item))?.commented === true
}

// ------------------------------------------------------------------ 1a blocking questions

/**
 * The foreground backend's open questions (spec §4). A connector without the 1a routes answers
 * 404; that is "no questions", not an error the user should see.
 */
export async function refreshQuestions(record: BackendRecord): Promise<void> {
  if (state.backendId !== record.id) set({ backendId: record.id, kanban: [], questions: [], questionsError: null, offers: [], offersError: null, kanbanFailed: {}, kanbanError: null, kanbanStaleAt: null })
  try {
    const raw = await clientFor(record).questions()
    if (state.backendId !== record.id) return
    set({ questions: parseQuestionList(raw), questionsError: null })
  } catch (error) {
    const status = (error as { status?: unknown } | null)?.status
    if (state.backendId !== record.id) return
    // 404/403 = this backend has no questions route (older connector, or the edge omits it).
    set({ questions: status === 404 || status === 403 ? [] : state.questions, questionsError: status === 404 || status === 403 ? null : 'Couldn\'t load questions. Pull to retry.' })
  }
}

/** Answer a question: record the decision, then deliver (the only resolve path, A1-3). */
export async function answerQuestion(record: BackendRecord, q: OpenQuestion, chosen: string, ref: string): Promise<DeliverResult> {
  const r = await deliverAnswer(clientFor(record), q, chosen, ref)
  if (r.status === 'offline') return { status: 'failed', error: OFFLINE_QUESTION }
  if (r.status === 'delivered' || r.status === 'superseded') {
    set({ questions: state.questions.filter((x) => x.id !== q.id) })
  }
  return r
}

// ------------------------------------------------------------------ offer cards

/**
 * The foreground backend's open and snoozed offers (spec §8.1). A connector without the offers
 * routes answers 404/403; that is "no offers", not an error the user should see.
 */
export async function refreshOffers(record: BackendRecord): Promise<void> {
  if (state.backendId !== record.id) set({ backendId: record.id, kanban: [], questions: [], questionsError: null, offers: [], offersError: null, kanbanFailed: {}, kanbanError: null, kanbanStaleAt: null })
  try {
    const raw = await clientFor(record).offers()
    if (state.backendId !== record.id) return
    set({ offers: parseOfferList(raw).offers, offersError: null })
  } catch (error) {
    const status = (error as { status?: unknown } | null)?.status
    if (state.backendId !== record.id) return
    set({ offers: status === 404 || status === 403 ? [] : state.offers, offersError: status === 404 || status === 403 ? null : "Couldn't load offers. Pull to retry." })
  }
}

/** Answer an offer: record the decision, then deliver (the only resolve path, AC-OF-13). */
export async function answerOffer(
  record: BackendRecord,
  o: Offer,
  choice: 'accept' | 'decline' | 'snooze',
  opts: { reason?: DeclineReason; note?: string; snooze?: 1 | 2 } = {}
): Promise<OfferDeliverResult> {
  const r = await deliverOfferAnswer(clientFor(record), o, choice, clientRef(o.id, Date.now()), opts)
  if (r.status === 'offline') return { status: 'failed', error: OFFLINE_OFFER }
  if (r.status === 'delivered' || r.status === 'superseded' || r.status === 'expired') {
    // A snooze stays open (it reappears quietly); the store keeps it so the group's own rule reads
    // its snoozed state. Every other terminal answer drops it from the list.
    set({ offers: choice === 'snooze' ? state.offers : state.offers.filter((x) => x.id !== o.id) })
  }
  return r
}

// ------------------------------------------------------------------ approve (T1)

export function class3Available(): boolean {
  try {
    return deviceKeys.capabilities().biometricStrong === 'available'
  } catch {
    return false
  }
}

/** What this screen showed: when, the hash of the drawn text, and whether it was read to the end. */
export interface Shown {
  at: number
  hash: string
  readToEnd: boolean
}

export function approveContext(record: BackendRecord, shown: Shown, slowDownAcknowledged: boolean, now = Date.now()): ApproveContext {
  return {
    approvalKey: record.approvalKey,
    class3: class3Available(),
    keyInvalidated: state.invalidated.includes(record.id),
    shownAt: shown.at,
    shownHash: shown.hash,
    readToEnd: shown.readToEnd,
    now,
    recentApprovals: state.approvals,
    slowDownAcknowledged
  }
}

/** Hold finished: run the gate (dwell, fatigue, Class 3 signature) and deliver `once`. */
export async function approve(record: BackendRecord, center: RequestCenter, id: string, ctx: ApproveContext): Promise<ApproveResult> {
  const result = await approveOnce(id, ctx, {
    center,
    origin: record.origin,
    deviceId: record.deviceId,
    sign: async (digest) => {
      await deviceKeys.signWithBiometric(aliasFor('approval', record.id), digest, {
        title: 'Approve this command',
        subtitle: 'Confirm with your fingerprint or face',
        cancel: 'Cancel'
      })
    },
    // Hardware RNG only; if it fails the gate fails (nothing is sent).
    randomChallenge: () => deviceKeys.randomBytes(16),
    recordApproval: async (at) => {
      await approvalLog.record(at).catch(() => undefined)
      set({ approvals: [...(await approvalLog.load().catch(() => state.approvals))] })
    }
  })
  if (!result.ok && 'keyError' in result && keyErrorCode({ code: result.keyError }) === 'key_invalidated' && !state.invalidated.includes(record.id)) {
    set({ invalidated: [...state.invalidated, record.id] })
  }
  return result
}
