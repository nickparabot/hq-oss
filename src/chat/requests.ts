/**
 * Server→client requests: approvals, clarify, sudo / secret / vault prompts (A4 / PRD S3).
 *
 * The vendored client advertises `client.capabilities {server_requests: true}` after every
 * gateway.ready (AC-58), so the backend sends this phone the requests of every session it has
 * attached (a chat it opened, or one the Inbox attached through `session.activate`).
 *
 *  - approval: T1. Approve once or Deny, nothing else: `session`, `always` and `all` are never
 *    sent (A-5, B.6). Approve goes through src/decisions/approve.ts (on screen >= 1 s, hold,
 *    Class 3 signature); nothing here can send any other approving choice.
 *  - clarify: T0. One answer per question, `{answers: {qid: text | null}}`.
 *  - sudo / secret / vault.*: read-only with Deny / Cancel (D-2, SR-1). The phone never collects a
 *    secret: the refusal is a JSON-RPC error frame, never a value.
 *  - window-owned bridges (preview, terminal, theme, tour…): declined with NOT_SHOWN.
 *  - anything else: not accepted, so the channel answers -32601.
 *
 * Delivery (AC-25 / AC-27): answers go through `request.answer {id, result}`, which says whether
 * the backend still waited ("ok") or the request had already ended ("expired": answered on another
 * surface, timed out, interrupted). A plain response frame would be dropped without a trace.
 *
 * Replay (AC-58, feasibility A4): when the socket drops, open requests turn `stale` (shown, not
 * answerable). The backend re-delivers the ones still open through `open_requests` on the next
 * resume / activate with the SAME id; the owner calls `resynced()` once every waiting session was
 * re-attached, and whatever did not come back ended elsewhere (AC-27).
 *
 * One RequestCenter per backend connection: an id is only ever answered on the backend that sent
 * it, and a re-delivery naming another session is ignored.
 */
import type { ServerRequest } from '../hermes/shared/src/json-rpc-channel'
import { contentHash } from '../decisions/shown'
import { utf8 } from '../pairing/bytes'

export type HeldKind = 'approval' | 'clarify' | 'sudo' | 'secret' | 'vault'
/** T1 = high risk (detail screen, hold + Class 3), T0 = one tap, RO = read-only (Deny / Cancel). */
export type Tier = 'T1' | 'T0' | 'RO' | 'O'
export type HeldState = 'open' | 'stale' | 'sending' | 'failed' | 'superseded'
export type EndReason = 'elsewhere' | 'expired'

export interface ApprovalInfo {
  /**
   * The command as the backend sent it (credential-shaped values already redacted server-side),
   * kept up to MAX_TEXT. Raw: the screen draws it through visibleText (A4 B-3).
   */
  command: string
  /**
   * The command or the reason was longer than MAX_TEXT and was cut: what runs is not what the
   * phone can show, so it can't be approved here (Security A4 B-2). Deny still works.
   */
  truncated: boolean
  /** The agent's / tool's stated reason. */
  description: string
  toolName: string
  /** The backend's smart-approval verdict flagged it. */
  smartDenied: boolean
  /** The backend offered `once` (otherwise Approve is never shown). */
  canOnce: boolean
  /** `params.request_id` (the approval queue id, for approval.received). */
  queueId: string
}

export interface ClarifyQuestion {
  qid: string
  question: string
  choices: string[]
  multi: boolean
  /** Locked on another surface before a replay (null = skipped). */
  locked?: string | null
}

export interface HeldRequest {
  id: string
  kind: HeldKind
  tier: Tier
  sessionId: string
  /** What is being asked, for display. Commands are shown in full (B.6), never logged. */
  title: string
  detail: string
  replayed: boolean
  /** When this phone first saw it (kept across replays): ordering and age. */
  receivedAt: number
  state: HeldState
  /** failed: why (shown with Retry). */
  error?: string
  /** superseded: how it ended without our answer, and when we learned it. */
  ended?: { reason: EndReason; at: number }
  approval?: ApprovalInfo
  clarify?: { questions: ClarifyQuestion[] }
}

/** `request.answer` (a fake in tests): 'ok' delivered, 'expired' the request had already ended. */
export type Deliver = (id: string, result: Record<string, unknown>) => Promise<'ok' | 'expired'>

export type AnswerOutcome = 'delivered' | 'superseded' | 'failed' | 'refused'

const HELD: ReadonlySet<string> = new Set(['approval', 'clarify', 'sudo', 'secret'])
/**
 * Vault prompts (unlock, save a login, a one-time code) ask for a secret: held Cancel-only like
 * `secret` (Security A3 N-3). Answering -32601 would settle them for every client and cancel the
 * desktop's prompt.
 */
const VAULT: ReadonlySet<string> = new Set(['vault.unlock_prompt', 'vault.save_login', 'vault.code'])
const WINDOW_OWNED: ReadonlySet<string> = new Set([
  'preview.read',
  'preview.act',
  'terminal.read',
  'window.read',
  'theme.apply',
  'theme.pick',
  'tour',
  'setup_beat',
  'display.install.sudo'
])
export const NOT_SHOWN_MESSAGE = 'HQ phone: this chat is not shown in a desktop window here.'
export const CANCEL_CODE = 4001
/** Superseded cards stay this long so an open decision screen can say what happened. */
export const ENDED_TTL_MS = 120_000
/** Bounds on what one request may make us keep (an authenticated backend misbehaving, AC-68). */
export const MAX_TEXT = 64 * 1024
/**
 * The longest command (UTF-8 bytes) the phone will approve (Security A4 B-2). Anything longer is
 * Deny only, "Answer on Desktop or the CLI": nobody reads 8 KB of shell on a phone.
 */
export const APPROVE_MAX_BYTES = 8 * 1024
const MAX_QUESTIONS = 5
const MAX_CHOICES = 20

function str(v: unknown, max = MAX_TEXT): string {
  return typeof v === 'string' ? v.slice(0, max) : ''
}

function params(req: { params?: unknown }): Record<string, unknown> {
  // Security A3 N-4: a null / non-object params must not throw.
  const p = req.params as unknown
  return p && typeof p === 'object' && !Array.isArray(p) ? (p as Record<string, unknown>) : {}
}

function cut(v: unknown): boolean {
  return typeof v === 'string' && v.length > MAX_TEXT
}

function parseApproval(p: Record<string, unknown>): ApprovalInfo {
  const choices = Array.isArray(p.choices) ? p.choices.filter((c): c is string => typeof c === 'string') : []
  return {
    command: str(p.command),
    truncated: cut(p.command) || cut(p.description),
    description: str(p.description),
    toolName: str(p.tool_name, 200),
    smartDenied: p.smart_denied === true,
    // No list = the backend's default (`once` is always first); an explicit list must offer it.
    canOnce: choices.length === 0 || choices.includes('once'),
    queueId: str(p.request_id, 200)
  }
}

/**
 * The backend suffixes the first (recommended) choice with " (Recommended)" before any surface
 * sees it (tools/clarify_tool.py mark_recommended) and strips it from answers. The phone marks the
 * first choice itself, so the suffix would show twice: drop it for display. The bare text is a
 * valid answer (clarify_gateway._match_label ignores the suffix).
 */
const RECOMMENDED_SUFFIX = /\s*\(recommended\)\s*$/i
export function stripRecommended(choice: string): string {
  return choice.replace(RECOMMENDED_SUFFIX, '').trim() || choice.trim()
}

function parseClarify(p: Record<string, unknown>): ClarifyQuestion[] {
  const answers = p.answers && typeof p.answers === 'object' && !Array.isArray(p.answers) ? (p.answers as Record<string, unknown>) : {}
  const qs = Array.isArray(p.questions) ? p.questions.slice(0, MAX_QUESTIONS) : []
  const out: ClarifyQuestion[] = []
  qs.forEach((raw, i) => {
    const q = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
    const question = str(q.question) || str(q.text)
    if (!question) return
    const choices = Array.isArray(q.choices)
      ? q.choices
          .filter((c): c is string => typeof c === 'string' && c.trim() !== '')
          .slice(0, MAX_CHOICES)
          .map((c) => stripRecommended(c).slice(0, 2000))
      : []
    const qid = str(q.qid, 200) || `q${i}`
    const entry: ClarifyQuestion = { qid, question, choices, multi: q.multi_select === true && choices.length > 0 }
    if (Object.prototype.hasOwnProperty.call(answers, qid)) entry.locked = typeof answers[qid] === 'string' ? (answers[qid] as string) : null
    out.push(entry)
  })
  return out
}

function describe(method: string, p: Record<string, unknown>, clarify: ClarifyQuestion[]): { title: string; detail: string } {
  switch (method) {
    case 'approval':
      return { title: 'Approval needed', detail: [str(p.description), str(p.command)].filter(Boolean).join('\n\n') }
    case 'clarify':
      return { title: 'The agent has a question', detail: clarify.map((q) => q.question).join('\n') }
    case 'sudo':
      return { title: 'Sudo password requested', detail: str(p.command) }
    case 'vault.unlock_prompt':
      return { title: 'Vault unlock requested', detail: str(p.display_name) || str(p.backend) }
    case 'vault.save_login':
      return { title: 'Save a login to the vault?', detail: str(p.site) || str(p.origin) }
    case 'vault.code':
      return { title: 'One-time code requested', detail: [str(p.site), str(p.hint)].filter(Boolean).join('\n') }
    default:
      return { title: `Secret requested: ${str(p.env_var, 200) || 'value'}`, detail: str(p.prompt) }
  }
}

function tierOf(kind: HeldKind): Tier {
  return kind === 'approval' ? 'T1' : kind === 'clarify' ? 'T0' : 'RO'
}

/** Too long to approve on the phone: cut at MAX_TEXT, or a command over APPROVE_MAX_BYTES (B-2). */
export function approvalTooLong(a: ApprovalInfo | undefined): boolean {
  return !!a && (a.truncated || utf8(a.command).length > APPROVE_MAX_BYTES)
}

/** A request id we can answer by: never blank (the backend would fall back to FIFO). */
function usableId(id: unknown): id is string {
  return typeof id === 'string' && id.trim() !== ''
}

/**
 * The `request.answer` sender (runtime.ts wires it to the connection). Refuses a blank or missing
 * id before anything reaches the wire: the backend resolves an id-less answer to the oldest
 * waiting request, which may not be the one on screen.
 */
export function answerVia(call: (method: string, params: Record<string, unknown>, timeoutMs: number) => Promise<{ status?: unknown } | null | undefined>): Deliver {
  return async (id, result) => {
    if (!usableId(id)) throw new Error('No request id: not sent. Answer on Desktop or the CLI.')
    const r = await call('request.answer', { id, result }, 30_000)
    return r?.status === 'ok' ? 'ok' : 'expired'
  }
}

/** Can the user act on this card right now (not stale, not in flight, not over)? */
export function answerable(r: Pick<HeldRequest, 'state'>): boolean {
  return r.state === 'open' || r.state === 'failed'
}

function errorText(error: unknown): string {
  const msg = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  return msg ? msg.slice(0, 200) : 'Not delivered'
}

export interface RequestCenterOptions {
  deliver?: Deliver
  now?: () => number
}

interface Entry {
  info: HeldRequest
  request: ServerRequest | null
}

export class RequestCenter {
  private readonly held = new Map<string, Entry>()
  private readonly listeners = new Set<() => void>()
  private snapshot: HeldRequest[] = []
  private deliverFn: Deliver | null
  private readonly now: () => number

  constructor(options: RequestCenterOptions = {}) {
    this.deliverFn = options.deliver ?? null
    this.now = options.now ?? (() => Date.now())
  }

  /** Wire `request.answer` once the connection exists (runtime.ts). */
  setDeliver(deliver: Deliver): void {
    this.deliverFn = deliver
  }

  /** The handler to register with `conn.onRequest`. */
  readonly handle = (req: ServerRequest): boolean => {
    if (WINDOW_OWNED.has(req.method)) {
      req.decline?.(NOT_SHOWN_MESSAGE)
      return true
    }
    const kind: HeldKind | null = HELD.has(req.method) ? (req.method as HeldKind) : VAULT.has(req.method) ? 'vault' : null
    if (!kind) return false
    // No id = nothing can answer it from here (an answer without one would hit the backend's
    // FIFO fallback). Take it off the channel and leave it to Desktop / the CLI.
    if (!usableId(req.id)) return true
    const p = params(req)
    const sessionId = str(p.session_id, 200)
    const existing = this.held.get(req.id)
    // An id is bound to the session it was first asked in: a re-delivery naming another session
    // (or another kind) is not the same request. Ignore it; the original card stays as it was.
    if (existing && (existing.info.sessionId !== sessionId || existing.info.kind !== kind)) return true
    const clarify = kind === 'clarify' ? parseClarify(p) : []
    const { title, detail } = describe(req.method, p, clarify)
    const info: HeldRequest = {
      id: req.id,
      kind,
      tier: tierOf(kind),
      sessionId,
      title,
      detail,
      replayed: !!req.replayed,
      receivedAt: existing?.info.receivedAt ?? this.now(),
      // The backend is the truth: a replay means it still waits, so a stale, failed or presumed-
      // ended card is open again (the server never re-delivers an id it settled). An answer in
      // flight stays in flight.
      state: existing?.info.state === 'sending' ? 'sending' : 'open'
    }
    if (kind === 'approval') info.approval = parseApproval(p)
    if (kind === 'clarify') info.clarify = { questions: clarify }
    this.held.set(req.id, { info, request: req })
    this.emit()
    return true
  }

  /** `request.cancel {id, reason}`: answered elsewhere, timed out or interrupted. */
  cancelled(id: string, reason?: string): void {
    const entry = this.held.get(id)
    if (!entry || entry.info.state === 'superseded') return
    // Our own answer raced the cancel: the answer's result decides what we show.
    if (entry.info.state === 'sending') return
    this.supersede(entry, reason === 'timeout' ? 'expired' : 'elsewhere')
    this.emit()
  }

  /** Socket generation gone: open cards turn stale until replay brings them back (or not). */
  clear(): void {
    let changed = false
    for (const entry of this.held.values()) {
      if (entry.info.state === 'open' || entry.info.state === 'failed') {
        entry.info = { ...entry.info, state: 'stale' }
        entry.request = null
        changed = true
      }
    }
    if (changed) this.emit()
  }

  /**
   * Every waiting session was re-attached after a reconnect or a cold start: whatever is still
   * stale was not replayed, so it ended while we were away (AC-27).
   */
  resynced(): void {
    let changed = false
    for (const entry of this.held.values()) {
      if (entry.info.state === 'stale') {
        this.supersede(entry, 'elsewhere')
        changed = true
      }
    }
    if (changed || this.hasExpired()) this.emit()
  }

  /** Remove a superseded card (the user saw the "already answered" note). */
  dismiss(id: string): void {
    const entry = this.held.get(id)
    if (entry && entry.info.state === 'superseded' && this.held.delete(id)) this.emit()
  }

  get(id: string): HeldRequest | undefined {
    return this.held.get(id)?.info
  }

  forSession(sessionId: string): HeldRequest[] {
    return this.snapshot.filter((r) => r.sessionId === sessionId)
  }

  all(): HeldRequest[] {
    return this.snapshot
  }

  /**
   * Deny an approval: one tap, no biometric (making things safer never needs one, B.6).
   * Clarify, sudo, secret and vault prompts are cancelled instead: never a value (SR-1).
   */
  async refuse(id: string): Promise<AnswerOutcome> {
    const entry = this.held.get(id)
    if (!entry || !answerable(entry.info)) return 'refused'
    if (entry.info.kind === 'approval') return this.send(entry, { choice: 'deny' })
    // Cancel rides the error frame on the socket that asked: `request.answer` only carries a
    // result, and an empty result to a sudo / secret prompt would be an (empty) answer.
    const req = entry.request
    if (!req) return 'refused'
    req.fail(CANCEL_CODE, 'cancelled on the HQ phone')
    this.held.delete(id)
    this.emit()
    return 'delivered'
  }

  /**
   * Approve once. ONLY src/decisions/approve.ts calls this, after the dwell, the scroll-to-end,
   * the hold and the Class 3 signature. `once` is the only approving choice this phone can ever
   * send. `shownHash` is contentHash of the request as the screen showed it: if the request was
   * replayed with other content since, or is too long to show in full, nothing is sent (A4 B-2/B-3).
   */
  async approveOnceAfterGate(id: string, shownHash: string): Promise<AnswerOutcome> {
    const entry = this.held.get(id)
    if (!entry || entry.info.kind !== 'approval' || !entry.info.approval?.canOnce || !answerable(entry.info)) return 'refused'
    if (approvalTooLong(entry.info.approval) || !shownHash || contentHash(entry.info) !== shownHash) return 'refused'
    return this.send(entry, { choice: 'once' })
  }

  /**
   * Answer a clarify request. Keys must be question ids the backend asked; a missing or null
   * entry is a skip. Questions already locked on another surface are left to the backend.
   */
  async answerClarify(id: string, answers: Record<string, string | string[] | null>): Promise<AnswerOutcome> {
    const entry = this.held.get(id)
    if (!entry || entry.info.kind !== 'clarify' || !answerable(entry.info)) return 'refused'
    const qs = entry.info.clarify?.questions ?? []
    if (qs.length === 0 || Object.keys(answers).some((k) => !qs.some((q) => q.qid === k))) return 'refused'
    const out: Record<string, string | null> = {}
    for (const q of qs) {
      if (q.locked !== undefined) continue
      const a = answers[q.qid]
      if (a === undefined || a === null) out[q.qid] = null
      else if (Array.isArray(a)) out[q.qid] = q.multi ? JSON.stringify(a.filter((x) => typeof x === 'string')) : (a[0] ?? null)
      else out[q.qid] = a
    }
    return this.send(entry, { answers: out })
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  private async send(entry: Entry, result: Record<string, unknown>): Promise<AnswerOutcome> {
    const deliver = this.deliverFn
    const id = entry.info.id
    if (!deliver || !usableId(id)) return 'refused'
    entry.info = { ...entry.info, state: 'sending', error: undefined }
    this.emit()
    let outcome: 'ok' | 'expired'
    try {
      outcome = await deliver(id, result)
    } catch (error) {
      const current = this.held.get(id)
      if (current && current.info.state === 'sending') {
        // Not delivered: the card stays, with the reason and Retry. Without a live socket it is
        // stale until the replay says whether it is still open.
        current.info = { ...current.info, state: current.request ? 'failed' : 'stale', error: errorText(error) }
        this.emit()
      }
      return 'failed'
    }
    const current = this.held.get(id)
    if (outcome === 'ok') {
      if (current) this.held.delete(id)
      this.emit()
      return 'delivered'
    }
    if (current) this.supersede(current, 'elsewhere')
    this.emit()
    return 'superseded'
  }

  private supersede(entry: Entry, reason: EndReason): void {
    entry.info = { ...entry.info, state: 'superseded', ended: { reason, at: this.now() }, error: undefined }
    entry.request = null
  }

  private hasExpired(): boolean {
    const cutoff = this.now() - ENDED_TTL_MS
    for (const e of this.held.values()) if (e.info.state === 'superseded' && (e.info.ended?.at ?? 0) < cutoff) return true
    return false
  }

  private emit(): void {
    const cutoff = this.now() - ENDED_TTL_MS
    for (const [id, e] of this.held) if (e.info.state === 'superseded' && (e.info.ended?.at ?? 0) < cutoff) this.held.delete(id)
    this.snapshot = [...this.held.values()].map((e) => e.info)
    for (const fn of this.listeners) fn()
  }
}
