/**
 * Inbox v0 model (PRD 8.1, D-8; AC-21, AC-22, AC-23a, AC-28): one list of open items for the
 * foreground backend — its server requests (approvals, clarify, read-only sudo / secret / vault)
 * and its Kanban `needs_input` cards. Pure, so ordering, grouping and snooze are unit-tested.
 *
 *  - Two groups (B.6 anti-fatigue): High risk (T1 approvals) first, then Questions (T0 + read-only).
 *    Oldest first inside each group.
 *  - Superseded requests are not listed (the decision screen shows their "already answered").
 *  - Snooze hides an item on this device until the snooze ends or the item's content changes.
 */
import type { HeldKind, HeldRequest, Tier } from '../chat/requests'
import { b64urlEncode, sha256, utf8 } from '../pairing/bytes'
import type { NeedsInputItem } from './kanban'
import type { OpenQuestion } from './questions'
import { questionKey, UNSIGNED_COPY } from './questions'
import type { RemoteItem } from '../push/wire'
import { SnoozeBook, type Snooze } from './local'

export type InboxSource = HeldKind | 'needs_input' | 'question'

export interface InboxItem {
  /** Stable per backend: `req:<request id>` or `kanban:<board>:<task id>`. */
  key: string
  source: InboxSource
  tier: Tier
  /** One line: what is being asked. */
  question: string
  /** Session title or Kanban card title / assignee. */
  context: string
  /** ms since epoch: first seen (requests) or blocked (Kanban). */
  at: number
  /** Content version for snooze (AC-28). */
  version: string
  /** The recommended option, shown as the primary button on T0 items (AC-22). Never for T1. */
  recommended: string | null
  request?: HeldRequest
  kanban?: NeedsInputItem
  /** 1a: the parsed question behind a `question` item (no countdown: it never expires). */
  questionPayload?: OpenQuestion
}

export interface InboxView {
  high: InboxItem[]
  other: InboxItem[]
  snoozed: number
}

function version(parts: unknown[]): string {
  return b64urlEncode(sha256(utf8(JSON.stringify(parts)))).slice(0, 16)
}

function firstLine(text: string, max = 200): string {
  const line = text.split('\n').find((l) => l.trim()) ?? ''
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

export function requestItem(r: HeldRequest, sessionTitle: string): InboxItem {
  let question = r.title
  let recommended: string | null = null
  let v: unknown[] = [r.kind, r.detail]
  if (r.kind === 'approval' && r.approval) {
    // The collapsed row names the tool and the reason; the command is shown in full only on the
    // detail screen, never ellipsised (B.6), so it is not squeezed into one line here.
    question = r.approval.description ? firstLine(r.approval.description) : `Run a ${r.approval.toolName || 'command'}?`
    v = [r.kind, r.approval.command, r.approval.description]
  } else if (r.kind === 'clarify' && r.clarify) {
    const q = r.clarify.questions.find((x) => x.locked === undefined) ?? r.clarify.questions[0]
    question = q ? firstLine(q.question) : r.title
    // Hermes convention: the agent's first choice is its recommendation. Only for a single
    // question: a batch opens the detail screen.
    recommended = r.clarify.questions.length === 1 && q && !q.multi && q.choices.length ? q.choices[0] : null
    v = [r.kind, r.clarify.questions.map((x) => [x.qid, x.question, x.choices])]
  } else if (r.detail) {
    question = `${r.title}: ${firstLine(r.detail, 120)}`
  }
  return { key: `req:${r.id}`, source: r.kind, tier: r.tier, question, context: sessionTitle, at: r.receivedAt, version: version(v), recommended, request: r }
}

export function kanbanItem(k: NeedsInputItem): InboxItem {
  const question = k.options?.prompt ? firstLine(k.options.prompt) : k.reason ? firstLine(k.reason) : k.title
  const recommended = k.options?.recommended ? (k.options.options.find((o) => o.key === k.options?.recommended)?.text ?? null) : null
  return {
    key: `kanban:${k.board}:${k.taskId}`,
    source: 'needs_input',
    tier: 'T0',
    question,
    context: [k.title, k.assignee ? `@${k.assignee}` : ''].filter(Boolean).join(' · '),
    at: k.blockedAt * 1000,
    version: version([k.title, k.reason]),
    recommended: recommended ? `${k.options?.recommended}: ${recommended}` : null,
    kanban: k
  }
}

/**
 * 1a: a parked card's question. High risk (T1) with the approvals, because the card cannot carry
 * on without it, and there is no recommended default unless the worker named one.
 */
export function questionItem(q: OpenQuestion): InboxItem {
  return {
    key: questionKey(q.id),
    source: 'question',
    tier: 'T1',
    question: q.question.split('\n').find((l) => l.trim())?.slice(0, 200) ?? q.question,
    context: [q.board, q.agent ? `@${q.agent}` : '', q.category].filter(Boolean).join(' · '),
    at: q.at || 0,
    version: version([q.question, q.options, q.recommended, UNSIGNED_COPY]),
    recommended: q.options.length === 1 ? q.options[0] : null,
    questionPayload: q
  }
}

export function buildInbox(input: {
  requests: readonly HeldRequest[]
  kanban: readonly NeedsInputItem[]
  questions?: readonly OpenQuestion[]
  sessionTitles: ReadonlyMap<string, string>
  snoozes: Record<string, Snooze>
  now: number
}): InboxView {
  const items = [
    ...input.requests.filter((r) => r.state !== 'superseded').map((r) => requestItem(r, input.sessionTitles.get(r.sessionId) ?? '')),
    ...input.kanban.map(kanbanItem),
    ...(input.questions ?? []).map(questionItem)
  ]
  let snoozed = 0
  const visible = items.filter((i) => {
    const hide = SnoozeBook.hides(input.snoozes, i.key, i.version, input.now)
    if (hide) snoozed += 1
    return !hide
  })
  const byAge = (a: InboxItem, b: InboxItem) => a.at - b.at || a.key.localeCompare(b.key)
  return {
    high: visible.filter((i) => i.tier === 'T1').sort(byAge),
    other: visible.filter((i) => i.tier !== 'T1').sort(byAge),
    snoozed
  }
}

/** "3 min", "2 h", "4 d" (AC-22 age). */
export function ageText(at: number, now: number): string {
  const s = Math.max(0, Math.floor((now - at) / 1000))
  if (s < 60) return 'now'
  if (s < 3600) return `${Math.floor(s / 60)} min`
  if (s < 86400) return `${Math.floor(s / 3600)} h`
  return `${Math.floor(s / 86400)} d`
}

/**
 * The inbox row's source chip is a taxonomy label (what kind of thing this is), never a status.
 * "Question" stays "Question" even though the card behind it is now "Waiting on you" (Kuda,
 * 2026-11-06): the chip answers "what is it", the row status answers "whose turn is it".
 */
export const SOURCE_LABEL: Record<InboxSource, string> = {
  approval: 'Approval',
  clarify: 'Question',
  sudo: 'Sudo',
  secret: 'Secret',
  vault: 'Vault',
  needs_input: 'Kanban',
  question: 'Question'
}

// ------------------------------------------------------------------ Inbox v1: every backend (AC-21)

export type InboxEntry =
  | { type: 'local'; key: string; at: number; item: InboxItem }
  | { type: 'remote'; key: string; at: number; backendId: string; item: RemoteItem }

/** Label for a background backend's item (its kind; the prompt itself is read after opening). */
export function remoteLabel(item: Pick<RemoteItem, 'kind'>): string {
  switch (item.kind) {
    case 'approval':
      return 'Approval'
    case 'sudo':
      return 'Sudo'
    case 'clarify':
      return 'Question'
    case 'needs_input':
      return 'Kanban'
    case 'question':
      return 'Question'
    default:
      return 'Request'
  }
}

/**
 * One list across backends: High risk (T1) first, then the rest; oldest first in each (AC-21).
 * The foreground backend's items come from its socket (`view`), every other backend's from its
 * REST inbox (`remotes`, keyed by local backend id).
 */
export function combineInbox(view: InboxView, remotes: Readonly<Record<string, { items: readonly RemoteItem[] }>>): { high: InboxEntry[]; other: InboxEntry[] } {
  const local = (items: InboxItem[]): InboxEntry[] => items.map((item) => ({ type: 'local', key: item.key, at: item.at, item }))
  const high = local(view.high)
  const other = local(view.other)
  for (const [backendId, r] of Object.entries(remotes)) {
    for (const item of r.items) {
      const entry: InboxEntry = { type: 'remote', key: `remote:${backendId}:${item.itemRef}`, at: item.at, backendId, item }
      if (item.tier === 'T1') high.push(entry)
      else other.push(entry)
    }
  }
  const byAge = (a: InboxEntry, b: InboxEntry) => a.at - b.at || a.key.localeCompare(b.key)
  return { high: high.sort(byAge), other: other.sort(byAge) }
}
