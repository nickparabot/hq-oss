/**
 * The chat transcript as a pure reducer over gateway events and resume snapshots (PRD AC-15,
 * AC-16, AC-17, AC-20c, AC-20d). No React, no I/O: the Node e2e harness runs this file as-is
 * (type stripping only, so no TS parameter properties or enums here).
 *
 * Mobile-first projection (PRD 3.6): the answer first, tool calls as one-line rows that expand
 * to args and result, reasoning collapsed. Tool results are clipped on the phone.
 */
import type { LocalMedia } from '../media/model'
import { chartFromToolArgs, isArtifactTool, type ChartArtifact } from './artifact'
import { stripMentionNote, type MentionChip } from './mentions'
import type { Autonomy } from './slash-policy'
import { toolSummary } from './tool-summary'

export type ToolStatus = 'running' | 'done' | 'error'
export type TurnEnd = 'complete' | 'interrupted' | 'error'

export interface UserItem {
  kind: 'user'
  id: string
  text: string
  /** Shown while prompt.submit is in flight. */
  sending?: boolean
  /** A mid-turn steer (session.steer), shown as such. */
  steer?: boolean
  /** D3 (AC-M17): files attached from this phone, rendered with the media tiles. Display only. */
  attachments?: LocalMedia[]
  /**
   * B1 (spec Part B.1): the agents this message named, read off HQ's own note for the chip under the
   * bubble. The raw note is never shown in the transcript.
   */
  mentions?: MentionChip[]
}

export interface AssistantItem {
  kind: 'assistant'
  id: string
  text: string
  reasoning: string
  streaming: boolean
  end?: TurnEnd
  error?: string
}

export interface ToolItem {
  kind: 'tool'
  id: string
  name: string
  summary: string
  status: ToolStatus
  args?: Record<string, unknown>
  /** Clipped result text (RESULT_CLIP). */
  result?: string
  durationS?: number
  /**
   * When this phone saw the step start (live runs only; history has no clock). The collapsed
   * Thinking line counts up from it while the step is in flight.
   */
  startedAt?: number
}

export interface NoticeItem {
  kind: 'notice'
  id: string
  text: string
  tone: 'info' | 'error'
}

/**
 * A typed block from the connector (v1: one kind, `chart`). The tool call's arguments ARE the
 * block, so the phone has everything it needs the moment the call starts — no fetch, no socket, no
 * second round trip. `fallback` is the connector's own text rendering, which every client that does
 * not know the block shows (docs/protocol/chat-artifacts.md); the app keeps it for the "numbers"
 * panel and for the case where the box refused the spec.
 */
export interface ArtifactItem {
  kind: 'artifact'
  id: string
  artifact: ChartArtifact
  fallback?: string
  status: ToolStatus
}

export type TranscriptItem = UserItem | AssistantItem | ToolItem | NoticeItem | ArtifactItem

export interface TodoEntry {
  id: string
  content: string
  status: 'pending' | 'in_progress' | 'completed' | 'cancelled'
}

export interface SubagentEntry {
  id: string
  goal: string
  status: string
  startedAt: number
  tool?: string
}

export interface UsageView {
  contextPercent?: number
  contextUsed?: number
  contextMax?: number
  model?: string
}

export interface TranscriptState {
  items: TranscriptItem[]
  running: boolean
  title: string
  model: string
  usage: UsageView
  /** Transient one-line status from status.update / tool.generating ("Preparing terminal…"). */
  status: string
  todos: TodoEntry[]
  subagents: SubagentEntry[]
  /** The gateway's own next-turn queue snapshot (resume), e.g. from another device. */
  serverQueued: string
  /** session.info yolo / approval_mode: drives the "Autonomy on" banner (R-A3-1). */
  autonomy: Autonomy
}

/** Events the reducer understands. Everything else is ignored (forward-compatible). */
export interface ChatEvent {
  type: string
  payload?: unknown
  session_id?: string
  seq?: number
  replayed?: boolean
}

export const RESULT_CLIP = 4000

/** session.info's `yolo` (already ORs the session flag, --yolo and approvals off) and `approval_mode`. */
export function autonomyFrom(info: Record<string, unknown> | null | undefined, prev: Autonomy): Autonomy {
  if (!info || typeof info !== 'object') return prev
  const yolo = typeof info.yolo === 'boolean' ? info.yolo : prev.yolo
  const approvalMode = typeof info.approval_mode === 'string' ? info.approval_mode.toLowerCase() : prev.approvalMode
  return yolo === prev.yolo && approvalMode === prev.approvalMode ? prev : { yolo, approvalMode }
}

export function emptyTranscript(): TranscriptState {
  return { items: [], running: false, title: '', model: '', usage: {}, status: '', todos: [], subagents: [], serverQueued: '', autonomy: { yolo: false, approvalMode: '' } }
}

let counter = 0
function localId(prefix: string): string {
  counter += 1
  return `${prefix}${Date.now().toString(36)}${counter.toString(36)}`
}

function obj(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export function clip(text: string, max = RESULT_CLIP): string {
  return text.length > max ? `${text.slice(0, max)}\n… (${text.length - max} more characters on the backend)` : text
}

function resultText(payload: Record<string, unknown>): string {
  const text = str(payload.result_text) || str(payload.summary)
  if (text) return clip(text)
  const result = payload.result
  if (result === undefined || result === null) return ''
  if (typeof result === 'string') return clip(result)
  try {
    return clip(JSON.stringify(result, null, 2))
  } catch {
    return ''
  }
}

function usageView(raw: unknown, prev: UsageView): UsageView {
  const u = obj(raw)
  if (!Object.keys(u).length) return prev
  return {
    contextPercent: num(u.context_percent) ?? prev.contextPercent,
    contextUsed: num(u.context_used) ?? prev.contextUsed,
    contextMax: num(u.context_max) ?? prev.contextMax,
    model: str(u.model) || prev.model
  }
}

const TODO_STATUSES = new Set(['pending', 'in_progress', 'completed', 'cancelled'])

export function parseTodos(raw: unknown): TodoEntry[] {
  if (!Array.isArray(raw)) return []
  const out: TodoEntry[] = []
  raw.forEach((t, i) => {
    const o = obj(t)
    const content = str(o.content) || str(o.text) || str(o.title)
    if (!content) return
    const status = str(o.status)
    out.push({ id: str(o.id) || String(i), content, status: (TODO_STATUSES.has(status) ? status : 'pending') as TodoEntry['status'] })
  })
  return out
}

/** True when a "reasoning" text is just (a prefix of, or the 500-char preview of) the answer. */
function echoesAnswer(answer: string, reasoning: string): boolean {
  const a = answer.trim()
  return !!a && !!reasoning && (a === reasoning || a.startsWith(reasoning) || reasoning.startsWith(a))
}

const FAILED_TOOL_STATUSES = new Set(['blocked', 'denied', 'error', 'failed', 'timeout', 'cancelled'])

/**
 * A tool failed when its summary says so, or when its result object carries an error / a failure
 * status. A command the approval gate BLOCKED comes back as
 * {"error": "BLOCKED: …", "status": "blocked", "exit_code": -1} with no failure summary.
 */
function toolFailed(p: Record<string, unknown>): boolean {
  if (/^error\b|^failed\b|^blocked\b/i.test(str(p.summary))) return true
  const r = p.result
  if (!r || typeof r !== 'object' || Array.isArray(r)) return false
  const o = r as Record<string, unknown>
  return !!str(o.error).trim() || FAILED_TOOL_STATUSES.has(str(o.status).toLowerCase())
}

function lastItem(state: TranscriptState): TranscriptItem | undefined {
  return state.items[state.items.length - 1]
}

/** The assistant bubble deltas append to: the last item if it is a streaming assistant. */
function openAssistant(state: TranscriptState): { state: TranscriptState; item: AssistantItem } {
  const last = lastItem(state)
  if (last && last.kind === 'assistant' && last.streaming) return { state, item: last }
  const item: AssistantItem = { kind: 'assistant', id: localId('a'), text: '', reasoning: '', streaming: true }
  return { state: { ...state, items: [...state.items, item] }, item }
}

function replaceItem<T extends TranscriptItem>(state: TranscriptState, id: string, patch: (item: T) => T): TranscriptState {
  const idx = state.items.findIndex((i) => i.id === id)
  if (idx < 0) return state
  const items = state.items.slice()
  items[idx] = patch(items[idx] as T)
  return { ...state, items }
}

function closeStreaming(state: TranscriptState, end: TurnEnd, error?: string): TranscriptState {
  let changed = false
  const items = state.items.map((item) => {
    if (item.kind === 'assistant' && item.streaming) {
      changed = true
      return { ...item, streaming: false, end, ...(error ? { error } : {}) }
    }
    if (item.kind === 'tool' && item.status === 'running' && end !== 'complete') {
      changed = true
      return { ...item, status: 'error' as const }
    }
    if (item.kind === 'artifact' && item.status === 'running' && end !== 'complete') {
      changed = true
      return { ...item, status: 'error' as const }
    }
    if (item.kind === 'user' && item.sending) {
      changed = true
      return { ...item, sending: false }
    }
    return item
  })
  return changed ? { ...state, items } : state
}

/** Apply one gateway event. Returns the same object when nothing changed. */
export function applyEvent(state: TranscriptState, event: ChatEvent): TranscriptState {
  const p = obj(event.payload)
  switch (event.type) {
    case 'message.start': {
      const next = openAssistant({ ...state, running: true })
      return next.state
    }
    case 'message.delta': {
      const text = str(p.text)
      if (!text) return state
      const { state: s, item } = openAssistant({ ...state, running: true, status: '' })
      return replaceItem<AssistantItem>(s, item.id, (a) => ({ ...a, text: a.text + text }))
    }
    case 'reasoning.delta': {
      const text = str(p.text)
      if (!text) return state
      const { state: s, item } = openAssistant({ ...state, running: true })
      return replaceItem<AssistantItem>(s, item.id, (a) => ({ ...a, reasoning: a.reasoning + text }))
    }
    case 'thinking.delta': {
      // Not reasoning: the agent's quiet spinner and wait notices share this callback
      // (tui_gateway/agent_callbacks.py). Each frame replaces the status line; "" clears it.
      const text = str(p.text)
      return text === state.status ? state : { ...state, status: text }
    }
    case 'reasoning.available': {
      // A completed reasoning block for non-streaming providers. The agent relays the model's
      // whole content through it (agent/turn_response_intake.py _relay_thinking), so a plain
      // answer arrives here too: drop it when it is the answer, as the desktop TUI does.
      const text = str(p.text).trim()
      if (!text) return state
      const { state: s, item } = openAssistant(state)
      return replaceItem<AssistantItem>(s, item.id, (a) => (a.reasoning || echoesAnswer(a.text, text) ? a : { ...a, reasoning: text }))
    }
    case 'tool.generating':
      return { ...state, running: true, status: `Preparing ${str(p.name) || 'a tool'}…` }
    case 'tool.start': {
      const id = str(p.tool_id) || localId('t')
      const name = str(p.name) || 'tool'
      const args = Object.keys(obj(p.args)).length ? obj(p.args) : undefined
      // Text after a tool call starts a new bubble below it.
      const closed = state.items.map((i) => (i.kind === 'assistant' && i.streaming && !i.text && !i.reasoning ? null : i)).filter(Boolean) as TranscriptItem[]
      const sealed = closed.map((i) => (i.kind === 'assistant' && i.streaming ? { ...i, streaming: false } : i))
      // A typed block (chart): its arguments are the whole block, so it is drawable now. A spec the
      // phone cannot read falls through to the ordinary tool row (the box's text rendering).
      const artifact = isArtifactTool(name) ? chartFromToolArgs(args) : null
      if (artifact) {
        if (sealed.some((i) => i.kind === 'artifact' && i.id === id)) return { ...state, items: sealed, running: true, status: '' }
        const item: ArtifactItem = { kind: 'artifact', id, artifact, status: 'running' }
        return { ...state, items: [...sealed, item], running: true, status: '' }
      }
      const existing = sealed.find((i) => i.kind === 'tool' && i.id === id)
      if (existing) return { ...state, items: sealed, running: true, status: '' }
      const item: ToolItem = { kind: 'tool', id, name, summary: toolSummary(name, args, str(p.context) || str(p.preview)), status: 'running', args, startedAt: Date.now() }
      return { ...state, items: [...sealed, item], running: true, status: '' }
    }
    case 'tool.complete': {
      const id = str(p.tool_id)
      const name = str(p.name) || 'tool'
      const args = Object.keys(obj(p.args)).length ? obj(p.args) : undefined
      const failed = toolFailed(p)
      if (isArtifactTool(name)) {
        const known = chartFromToolArgs(args)
        const prior = id ? (state.items.find((i) => i.kind === 'artifact' && i.id === id) as ArtifactItem | undefined) : undefined
        const artifact = prior?.artifact ?? known
        // A refused spec the phone had already drawn is replaced by its text (never bars the box
        // did not accept); a refusal with nothing drawn stays an ordinary tool row, with the reason.
        if (artifact && (!failed || prior)) {
          const text = failed ? '' : resultText(p)
          const done: ArtifactItem = { kind: 'artifact', id: prior?.id ?? (id || localId('t')), artifact, status: failed ? 'error' : 'done', ...(text ? { fallback: text } : {}) }
          const items = prior ? state.items.map((i) => (i === prior ? done : i)) : [...state.items, done]
          const todos = Array.isArray(p.todos) ? parseTodos(p.todos) : state.todos
          return { ...state, items, todos }
        }
      }
      const done: Partial<ToolItem> = { status: failed ? 'error' : 'done', result: resultText(p), durationS: num(p.duration_s) }
      let next = state
      if (id && state.items.some((i) => i.kind === 'tool' && i.id === id)) {
        next = replaceItem<ToolItem>(state, id, (t) => ({ ...t, ...done, args: t.args ?? args, summary: str(p.summary) ? toolSummary(t.name, t.args ?? args, str(p.summary)) : t.summary }))
      } else {
        const item: ToolItem = { kind: 'tool', id: id || localId('t'), name, summary: toolSummary(name, args, str(p.summary)), status: 'done', args, ...done }
        next = { ...state, items: [...state.items, item] }
      }
      const todos = Array.isArray(p.todos) ? parseTodos(p.todos) : next.todos
      return { ...next, todos }
    }
    case 'message.complete': {
      const status = str(p.status)
      const end: TurnEnd = status === 'interrupted' ? 'interrupted' : status === 'error' || str(p.error) ? 'error' : 'complete'
      let next = state
      const finalText = typeof p.text === 'string' ? p.text : ''
      const last = lastItem(next)
      if (finalText && !(last && last.kind === 'assistant' && last.streaming && last.text)) {
        // No deltas arrived (non-streaming provider or replay gap): paint the final text.
        const opened = openAssistant(next)
        next = replaceItem<AssistantItem>(opened.state, opened.item.id, (a) => ({ ...a, text: finalText }))
      } else if (finalText && last && last.kind === 'assistant' && last.streaming && finalText.length > last.text.length && finalText.startsWith(last.text)) {
        next = replaceItem<AssistantItem>(next, last.id, (a) => ({ ...a, text: finalText }))
      }
      const reasoning = str(p.reasoning)
      if (reasoning) {
        const l = lastItem(next)
        if (l && l.kind === 'assistant' && !l.reasoning) next = replaceItem<AssistantItem>(next, l.id, (a) => ({ ...a, reasoning }))
      }
      // reasoning.available can precede the deltas (non-streaming providers): once the answer is
      // known, a "reasoning" block that only repeats it goes.
      const tail = lastItem(next)
      if (tail && tail.kind === 'assistant' && tail.reasoning && echoesAnswer(tail.text, tail.reasoning.trim())) {
        next = replaceItem<AssistantItem>(next, tail.id, (a) => ({ ...a, reasoning: '' }))
      }
      if (end === 'interrupted' && !(lastItem(next)?.kind === 'assistant')) {
        const opened = openAssistant(next)
        next = opened.state
      }
      next = closeStreaming(next, end, str(p.error) || str(p.failure_reason) || undefined)
      return { ...next, running: false, status: '', usage: usageView(p.usage, next.usage) }
    }
    case 'status.update': {
      const text = str(p.text)
      return text === state.status ? state : { ...state, status: text }
    }
    case 'error': {
      const message = str(p.message) || 'The backend reported an error.'
      return { ...state, items: [...state.items, { kind: 'notice', id: localId('n'), text: message, tone: 'error' }] }
    }
    case 'session.title': {
      const title = str(p.title)
      return title && title !== state.title ? { ...state, title } : state
    }
    case 'session.usage':
      return { ...state, usage: usageView(p.usage, state.usage) }
    case 'session.info': {
      const running = typeof p.running === 'boolean' ? p.running : state.running
      return {
        ...state,
        running,
        title: str(p.title) || state.title,
        model: str(p.model) || state.model,
        usage: usageView(p.usage, state.usage),
        autonomy: autonomyFrom(p, state.autonomy)
      }
    }
    case 'todo.updated':
      return { ...state, todos: parseTodos(p.todos) }
    case 'subagent.start':
    case 'subagent.spawn_requested':
    case 'subagent.progress':
    case 'subagent.tool':
    case 'subagent.thinking': {
      const id = str(p.subagent_id)
      if (!id) return state
      const existing = state.subagents.find((s) => s.id === id)
      const entry: SubagentEntry = {
        id,
        goal: str(p.goal) || existing?.goal || 'Subagent',
        status: str(p.status) || existing?.status || 'running',
        startedAt: existing?.startedAt ?? Date.now(),
        tool: str(p.tool_name) || existing?.tool
      }
      const subagents = existing ? state.subagents.map((s) => (s.id === id ? entry : s)) : [...state.subagents, entry]
      return { ...state, subagents }
    }
    case 'subagent.complete': {
      const id = str(p.subagent_id)
      if (!id) return state
      return { ...state, subagents: state.subagents.filter((s) => s.id !== id) }
    }
    default:
      return state
  }
}

/** Optimistic user bubble for a submitted prompt or steer. */
export function addUserMessage(state: TranscriptState, text: string, options: { steer?: boolean; attachments?: LocalMedia[] } = {}): { state: TranscriptState; id: string } {
  const id = localId('u')
  // B1: the message on the wire carries HQ's mention note; the bubble shows the user's own words.
  const { text: body, mentions } = stripMentionNote(text)
  const item: UserItem = {
    kind: 'user',
    id,
    text: body,
    sending: !options.steer,
    ...(options.steer ? { steer: true } : {}),
    ...(options.attachments?.length ? { attachments: options.attachments } : {}),
    ...(mentions.length ? { mentions } : {})
  }
  return { state: { ...state, items: [...state.items, item], running: options.steer ? state.running : true }, id }
}

export function markUserSent(state: TranscriptState, id: string, ok: boolean, error?: string): TranscriptState {
  const next = replaceItem<UserItem>(state, id, (u) => ({ ...u, sending: false }))
  if (ok) return next
  return {
    ...next,
    running: false,
    items: [...next.items, { kind: 'notice', id: localId('n'), text: error ? `Not sent: ${error}` : 'Not sent.', tone: 'error' }]
  }
}

export function addNotice(state: TranscriptState, text: string, tone: NoticeItem['tone'] = 'info'): TranscriptState {
  return { ...state, items: [...state.items, { kind: 'notice', id: localId('n'), text, tone }] }
}

/** Shape of one stored message from session.resume / session.history (tui_gateway/session_history.py). */
export interface HistoryMessage {
  role: string
  text?: string | null
  name?: string | null
  context?: string | null
  args?: Record<string, unknown> | null
  reasoning?: string | null
  tool_call_id?: string | null
  row_id?: number | null
  display_kind?: string | null
  [key: string]: unknown
}

export interface ResumeSnapshot {
  messages?: HistoryMessage[] | null
  running?: boolean | null
  info?: Record<string, unknown> | null
  inflight?: { assistant?: string; user?: string; streaming?: boolean; corrections?: string[] | null; error?: string | null; status?: string | null } | null
  queued?: { user?: string } | null
  todo_state?: { todos?: unknown[] } | null
}

/** Rebuild the transcript from a resume snapshot (stored history plus the live in-flight turn). */
export function fromSnapshot(snapshot: ResumeSnapshot, prev: TranscriptState = emptyTranscript()): TranscriptState {
  const items: TranscriptItem[] = []
  for (const m of snapshot.messages ?? []) {
    if (!m || typeof m !== 'object') continue
    const key = m.row_id != null ? `r${m.row_id}` : localId('h')
    if (m.role === 'user') {
      const { text, mentions } = stripMentionNote(str(m.text))
      if (text) items.push({ kind: 'user', id: key, text, ...(m.display_kind === 'steer' ? { steer: true } : {}), ...(mentions.length ? { mentions } : {}) })
    } else if (m.role === 'assistant') {
      const text = str(m.text)
      const reasoning = str(m.reasoning)
      if (text || reasoning) items.push({ kind: 'assistant', id: key, text, reasoning, streaming: false, end: 'complete' })
    } else if (m.role === 'tool') {
      const name = str(m.name) || 'tool'
      const args = m.args && typeof m.args === 'object' ? m.args : undefined
      const chart = isArtifactTool(name) ? chartFromToolArgs(args as Record<string, unknown> | undefined) : null
      if (chart) {
        // A chart from history re-renders with no socket at all: the block was the call's arguments.
        const fallback = str(m.text)
        items.push({ kind: 'artifact', id: str(m.tool_call_id) || key, artifact: chart, status: 'done', ...(fallback ? { fallback } : {}) })
      } else {
        items.push({ kind: 'tool', id: str(m.tool_call_id) || key, name, summary: toolSummary(name, args, str(m.context)), status: 'done', args })
      }
    } else if (m.role === 'system' && str(m.text)) {
      items.push({ kind: 'notice', id: key, text: str(m.text), tone: 'info' })
    }
  }
  const running = snapshot.running === true
  const inflight = snapshot.inflight
  if (inflight && (running || inflight.streaming)) {
    const user = stripMentionNote(str(inflight.user))
    const lastUser = [...items].reverse().find((i) => i.kind === 'user') as UserItem | undefined
    if (user.text && lastUser?.text !== user.text) {
      items.push({ kind: 'user', id: localId('u'), text: user.text, ...(user.mentions.length ? { mentions: user.mentions } : {}) })
    }
    for (const c of inflight.corrections ?? []) {
      if (!c) continue
      const steer = stripMentionNote(c)
      if (steer.text) items.push({ kind: 'user', id: localId('u'), text: steer.text, steer: true, ...(steer.mentions.length ? { mentions: steer.mentions } : {}) })
    }
    items.push({ kind: 'assistant', id: localId('a'), text: str(inflight.assistant), reasoning: '', streaming: running, ...(inflight.error ? { error: inflight.error, end: 'error' as const } : {}) })
  }
  const info = obj(snapshot.info)
  return {
    ...prev,
    items,
    running,
    title: str(info.title) || prev.title,
    model: str(info.model) || prev.model,
    usage: usageView(info.usage, prev.usage),
    autonomy: autonomyFrom(info, prev.autonomy),
    status: '',
    todos: snapshot.todo_state ? parseTodos(snapshot.todo_state.todos) : prev.todos,
    subagents: running ? prev.subagents : [],
    serverQueued: str(snapshot.queued?.user)
  }
}

/** AC-59: the window of items to render (tail first, grows 30 at a time). */
export const PAGE_SIZE = 30

export function visibleWindow<T>(items: T[], pages: number): { items: T[]; hiddenBefore: number } {
  const count = Math.max(1, pages) * PAGE_SIZE
  const start = Math.max(0, items.length - count)
  return { items: items.slice(start), hiddenBefore: start }
}
