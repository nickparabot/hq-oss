/**
 * One conversation over a backend connection: create / resume, send, steer, stop, the client
 * queue, rename / branch / archive, model switch and reconnect recovery (AC-15..AC-20d, AC-58).
 *
 * Pure TS over an injected transport, so the Node e2e harness drives the same code against a
 * real gateway. Identity: `storedId` is the durable session row (lists, routes); `liveId` is the
 * gateway's runtime id that events carry. Both can change (resume returns a fresh live id).
 */
import {
  AttachmentError,
  PDF_MAX_PAGES,
  asLocalMedia,
  composePrompt,
  detachImages,
  displayText,
  uploadAttachment,
  type Attachment,
  type AttachIo,
  type AttachmentStatus
} from '../attachments/attachments'
import type { Project } from '../projects/model'
import { sessionCreateParams } from '../projects/folders'
import type { AutonomyChange } from './slash'
import {
  addNotice,
  autonomyFrom,
  addUserMessage,
  applyEvent,
  emptyTranscript,
  fromSnapshot,
  markUserSent,
  type ChatEvent,
  type ResumeSnapshot,
  type TranscriptItem,
  type TranscriptState
} from './transcript'

export interface ChatTransport {
  request<T>(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T>
  onAny(handler: (event: ChatEvent) => void): () => void
  onReady(handler: () => void): () => void
  /** The app came back and the same socket proved alive (R-BG-1): catch up, nothing to rebind. */
  onResumed?(handler: () => void): () => void
  /** Vendored client: resolves when this session's reconnect replay has been dispatched. */
  sessionReplayBarrier?(sessionId: string): Promise<boolean> | undefined
}

export interface QueuedEntry {
  id: string
  text: string
  queuedAt: number
}

export interface ChatView {
  transcript: TranscriptState
  queue: QueuedEntry[]
  storedId: string | null
  liveId: string | null
  loading: boolean
  /** Set when opening failed; the screen shows it with Retry. */
  loadError: string
  /** One-shot toast text ("Steer queued for next checkpoint"). */
  toast: string
  /** AC-57: epoch ms of the offline copy on screen (read-only), or null when live. */
  cachedAt?: number | null
  /** D9b (AC-P18): the project folder this new chat starts in (header meta), or ''. */
  folderLabel?: string
  /** D9b (AC-P18, RC-C6): the local "Started without the … folder" line. Never sent anywhere. */
  folderNotice?: string | null
}

/** AC-57: the last 50 messages of a recent session, kept encrypted on the phone (vault.ts). */
export const OFFLINE_MESSAGES = 50

export interface TranscriptCache {
  load(sessionId: string): Promise<{ at: number; items: TranscriptItem[] } | null>
  save(sessionId: string, items: TranscriptItem[]): Promise<void>
}

/**
 * What an offline copy keeps (SR-19 "minimal"): finished user and assistant messages only, no
 * reasoning, no tool calls or their output, no notices. The newest OFFLINE_MESSAGES.
 *
 * A typed block (v1: a chart) is kept with them: it is display data a message carries — the same
 * class as the message text — not tool output, and the card's offline requirement is that a chart
 * re-renders with no socket. It is capped at the block's own limits (src/chat/artifact.ts), so a
 * cached chart cannot be larger than the spec that drew it.
 */
export function offlineItems(items: readonly TranscriptItem[]): TranscriptItem[] {
  const out: TranscriptItem[] = []
  for (const i of items) {
    if (i.kind === 'user' && i.text && !i.sending) out.push({ kind: 'user', id: i.id, text: i.text, ...(i.steer ? { steer: true } : {}) })
    else if (i.kind === 'assistant' && i.text && !i.streaming) out.push({ kind: 'assistant', id: i.id, text: i.text, reasoning: '', streaming: false, ...(i.end ? { end: i.end } : {}) })
    else if (i.kind === 'artifact') out.push({ kind: 'artifact', id: i.id, artifact: i.artifact, status: i.status, ...(i.fallback ? { fallback: i.fallback } : {}) })
  }
  return out.slice(-OFFLINE_MESSAGES)
}

export type SteerOutcome = 'steered' | 'queued' | 'rejected'

export interface AttachmentHooks {
  io: AttachIo
  onStatus(id: string, status: AttachmentStatus, error?: string): void
}

export type AttachmentSendResult = { ok: true } | { ok: false; failedId?: string; message: string }

interface CreateResult {
  session_id: string
  stored_session_id?: string
  info?: Record<string, unknown>
}

interface ResumeResult extends ResumeSnapshot {
  session_id: string
  stored_session_id?: string | null
}

export function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  return typeof error === 'string' ? error : 'Something went wrong.'
}

let qcounter = 0

export class ChatSession {
  readonly profile: string
  private readonly t: ChatTransport
  private view: ChatView
  private readonly listeners = new Set<() => void>()
  private readonly unsubs: (() => void)[] = []
  /** Highest seq applied for the current live id (reconnect gap detection). */
  private lastSeq = 0
  /**
   * Do we know the replay-ring position the transcript is at? A `session.resume` snapshot carries
   * no seq, so right after one we read the ring's `latest_seq` (adoptWatermark). Until that
   * lands, a catch-up from seq 0 would replay the whole ring on top of the snapshot (every
   * message shown twice after coming back to HQ), so recovery re-resumes instead.
   */
  private seqKnown = true
  private draining = false
  private creating: Promise<string> | null = null
  private disposed = false
  private readonly onCreated?: (storedId: string) => void
  private readonly onUserSent?: (storedId: string) => void
  /** D9 (AC-P17): awaited after session.create and before the first prompt; errors are ignored. */
  private readonly afterCreate?: (storedId: string) => Promise<unknown>
  /** D9b (HQ-RS-9): the FRESH project record a new chat starts in; the only source of `cwd`. */
  private readonly startProject: Pick<Project, 'folder'> | null
  private readonly cache?: TranscriptCache

  constructor(
    transport: ChatTransport,
    options: {
      profile: string
      storedId?: string | null
      onCreated?: (storedId: string) => void
      /** D8 (C-10): a prompt, steer or queued message from this phone was accepted, in a chat with a stored id. */
      onUserSent?: (storedId: string) => void
      afterCreate?: (storedId: string) => Promise<unknown>
      /** D9b: a new chat inside a project, from a fresh `GET projects` (HQ-RS-9), and its local notice. */
      startIn?: { project: Pick<Project, 'folder'> | null; folderLabel: string; notice: string | null } | null
      cache?: TranscriptCache
    }
  ) {
    this.t = transport
    this.profile = options.profile
    this.onCreated = options.onCreated
    this.onUserSent = options.onUserSent
    this.afterCreate = options.afterCreate
    this.startProject = !options.storedId ? (options.startIn?.project ?? null) : null
    this.cache = options.cache
    this.view = { transcript: emptyTranscript(), queue: [], storedId: options.storedId ?? null, liveId: null, loading: !!options.storedId, loadError: '', toast: '' }
    if (!options.storedId && options.startIn) this.view = { ...this.view, folderLabel: options.startIn.folderLabel, folderNotice: options.startIn.notice }
    this.unsubs.push(transport.onAny((e) => this.handleEvent(e)))
    this.unsubs.push(transport.onReady(() => void this.recover()))
    if (transport.onResumed) this.unsubs.push(transport.onResumed(() => void this.catchUp()))
  }

  get current(): ChatView {
    return this.view
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  dispose(): void {
    this.disposed = true
    for (const u of this.unsubs) u()
    this.listeners.clear()
  }

  private set(patch: Partial<ChatView>): void {
    this.view = { ...this.view, ...patch }
    for (const fn of this.listeners) fn()
  }

  private userSent(): void {
    const id = this.view.storedId
    if (!id || !this.onUserSent) return
    try {
      this.onUserSent(id)
    } catch {
      // A local mark must never break a send.
    }
  }

  private setTranscript(transcript: TranscriptState): void {
    if (transcript === this.view.transcript) return
    const ended = this.view.transcript.running && !transcript.running
    this.set({ transcript })
    if (ended) this.saveOffline()
  }

  private saveOffline(): void {
    const id = this.view.storedId
    if (!this.cache || !id) return
    const items = offlineItems(this.view.transcript.items)
    if (items.length) void this.cache.save(id, items).catch(() => undefined)
  }

  /**
   * AC-57: while the backend can't be reached, show this session's offline copy (read-only).
   * Never replaces a live transcript; a later resume replaces the copy.
   */
  async showCached(): Promise<boolean> {
    const id = this.view.storedId
    if (!this.cache || !id || this.view.liveId || this.view.transcript.items.length) return false
    const c = await this.cache.load(id).catch(() => null)
    if (this.disposed || !c || !c.items.length || this.view.liveId || this.view.transcript.items.length) return false
    this.set({ transcript: { ...emptyTranscript(), items: c.items }, cachedAt: c.at, loading: false })
    return true
  }

  clearToast(): void {
    if (this.view.toast) this.set({ toast: '' })
  }

  private p(extra: Record<string, unknown> = {}): Record<string, unknown> {
    return this.profile ? { profile: this.profile, ...extra } : extra
  }

  // ── open / resume ──────────────────────────────────────────────────────────

  /** Resume a stored session from its tail (AC-20). No-op for a new chat. */
  async open(): Promise<void> {
    const stored = this.view.storedId
    if (!stored) return
    this.set({ loading: true, loadError: '' })
    try {
      await this.resume(stored)
    } catch (error) {
      if (await this.showCached()) return
      this.set({ loading: false, loadError: this.view.cachedAt ? '' : errorText(error) })
    }
  }

  private async resume(sessionId: string): Promise<void> {
    // inline_images=false: images render as "[image]" so a phone history read stays small (PRD 3.6).
    const r = await this.t.request<ResumeResult>('session.resume', this.p({ session_id: sessionId, inline_images: false }), 60_000)
    if (this.disposed) return
    this.lastSeq = 0
    this.seqKnown = false
    const transcript = fromSnapshot(r, this.view.transcript)
    this.set({ transcript, liveId: r.session_id, storedId: r.stored_session_id || this.view.storedId || sessionId, loading: false, loadError: '', cachedAt: null })
    this.saveOffline()
    await this.adoptWatermark(r.session_id)
  }

  /**
   * The snapshot already holds everything up to now; take the ring's current seq as our
   * watermark. Live frames for this session reach this socket in order, so any frame stamped
   * before the answer was applied before it (and the max keeps it).
   */
  private async adoptWatermark(live: string): Promise<void> {
    try {
      const w = await this.t.request<{ latest_seq?: unknown }>('session.events.since', { session_id: live, last_seen: Number.MAX_SAFE_INTEGER }, 15_000)
      if (this.disposed || this.view.liveId !== live || typeof w?.latest_seq !== 'number') return
      this.lastSeq = Math.max(this.lastSeq, w.latest_seq)
      this.seqKnown = true
    } catch {
      // Unknown watermark: the next recovery re-resumes (correct, just heavier).
    }
  }

  /**
   * After a reconnect (AC-58). The gateway binds a live session's event stream to the socket
   * that opened it, so a new socket gets nothing for this chat until it re-attaches:
   *
   *  1. wait for the vendored client's `session.events.since` replay of the gap;
   *  2. `session.activate` (omit_messages) rebinds the live session to this socket, as the
   *     desktop does;
   *  3. catch up on frames written between the replay and the rebind (they went to the dead
   *     socket) with our own `session.events.since` from the last applied seq.
   *
   * When the session is no longer live (reaped, backend restarted) or the replay ring lost part
   * of the gap (truncated), the stored transcript is the truth: `session.resume`.
   */
  private async recover(): Promise<void> {
    const live = this.view.liveId
    if (!live || this.disposed) return
    const barrier = this.t.sessionReplayBarrier?.(live)
    if (barrier) {
      const ok = await barrier
      if (!ok) return // socket lost again; the next ready retries
    }
    if (this.disposed || this.view.liveId !== live) return
    try {
      await this.t.request('session.activate', this.p({ session_id: live, omit_messages: true }))
    } catch {
      await this.resumeAfterGap(live)
      return
    }
    if (!this.seqKnown) {
      await this.resumeAfterGap(live)
      return
    }
    let since: { events?: ChatEvent[]; truncated?: boolean } | null = null
    try {
      since = await this.t.request<{ events?: ChatEvent[]; truncated?: boolean }>('session.events.since', { session_id: live, last_seen: this.lastSeq })
    } catch {
      since = null
    }
    if (this.disposed || this.view.liveId !== live) return
    if (!since || since.truncated === true || !Array.isArray(since.events)) {
      await this.resumeAfterGap(live)
      return
    }
    for (const event of since.events) this.handleEvent({ ...event, replayed: true })
  }

  /**
   * Back from the background on the SAME socket (R-BG-1 grace, or JS was frozen while the socket
   * lived). The binding is intact, so no activate: just fetch anything after the last applied seq
   * (frames the frozen JS never ran are deduped by seq). A truncated window re-resumes.
   */
  async catchUp(): Promise<void> {
    const live = this.view.liveId
    if (!live || this.disposed) return
    if (!this.seqKnown) {
      await this.resumeAfterGap(live)
      return
    }
    let since: { events?: ChatEvent[]; truncated?: boolean } | null = null
    try {
      since = await this.t.request<{ events?: ChatEvent[]; truncated?: boolean }>('session.events.since', { session_id: live, last_seen: this.lastSeq })
    } catch {
      return // the socket dropped after all; the reconnect's recover() takes over
    }
    if (this.disposed || this.view.liveId !== live) return
    if (since.truncated === true || !Array.isArray(since.events)) {
      await this.resumeAfterGap(live)
      return
    }
    for (const event of since.events) this.handleEvent({ ...event, replayed: true })
  }

  private async resumeAfterGap(live: string): Promise<void> {
    try {
      await this.resume(this.view.storedId || live)
    } catch (error) {
      this.set({ transcript: addNotice(this.view.transcript, `Couldn't refresh this chat: ${errorText(error)}`, 'error') })
    }
  }

  // ── events ────────────────────────────────────────────────────────────────

  private handleEvent(event: ChatEvent): void {
    const live = this.view.liveId
    if (!live || event.session_id !== live) return
    if (typeof event.seq === 'number') {
      // Seq is monotonic per live session: anything at or below the last applied one is a
      // duplicate from overlapping replays (vendored replay + our catch-up).
      if (this.lastSeq > 0 && event.seq <= this.lastSeq) return
      this.lastSeq = event.seq
    }
    const wasRunning = this.view.transcript.running
    this.setTranscript(applyEvent(this.view.transcript, event))
    if (event.type === 'message.complete' || (wasRunning && !this.view.transcript.running)) void this.drain()
  }

  // ── sending ───────────────────────────────────────────────────────────────

  private async ensureLive(): Promise<string> {
    if (this.view.liveId) return this.view.liveId
    if (!this.creating) {
      this.creating = (async () => {
        // D9b (HQ-RS-9): the one builder; `cwd` only from the fresh project record, if any.
        const params = sessionCreateParams(this.profile, this.startProject)
        const r = await this.t.request<CreateResult>('session.create', params, 60_000)
        this.lastSeq = 0
        this.seqKnown = true // a new session's ring starts empty
        const stored = r.stored_session_id || r.session_id
        // C.5 folder chip: from the live info's cwd. If the gateway didn't keep the folder (it
        // can't isdir it), say so locally instead of showing a label it isn't using.
        const asked = typeof params.cwd === 'string' ? params.cwd : ''
        const gotCwd = typeof r.info?.cwd === 'string' ? r.info.cwd : null
        const folderMoved = !!asked && gotCwd !== null && gotCwd !== asked
        this.set({
          ...(folderMoved ? { folderLabel: '', folderNotice: `Started without the ${this.view.folderLabel || 'project'} folder (not found on this backend)` } : {}),
          liveId: r.session_id,
          storedId: stored,
          transcript: { ...this.view.transcript, model: String(r.info?.model ?? ''), autonomy: autonomyFrom(r.info, this.view.transcript.autonomy) }
        })
        this.onCreated?.(stored)
        // D9 (AC-P17): file a chat started inside a project before its first prompt. The hook
        // persists its own retry, so a failure here never stops the chat.
        if (this.afterCreate) await this.afterCreate(stored).catch(() => undefined)
        return r.session_id
      })().finally(() => {
        this.creating = null
      })
    }
    return this.creating
  }

  /** Send a new turn. While a turn runs the UI calls `steer` or `enqueue` instead (AC-17/18). */
  async send(text: string): Promise<boolean> {
    const body = text.trim()
    if (!body) return false
    const { state, id } = addUserMessage(this.view.transcript, body)
    this.setTranscript(state)
    try {
      const sid = await this.ensureLive()
      const r = await this.t.request<{ status?: string }>('prompt.submit', this.p({ session_id: sid, text: body }), 60_000)
      this.setTranscript(markUserSent(this.view.transcript, id, true))
      this.userSent()
      if (r?.status === 'queued') this.set({ toast: 'The agent was busy. Your message runs next.' })
      return true
    } catch (error) {
      this.setTranscript(markUserSent(this.view.transcript, id, false, errorText(error)))
      return false
    }
  }

  /**
   * Send a turn with attachments (AC-35/36/38). Each attachment is uploaded into the live
   * session first, then the prompt goes out with the file refs. If any upload fails nothing is
   * sent: images already queued on the backend are detached (so Retry doesn't attach them twice)
   * and the caller keeps the draft and the attachments.
   */
  async sendWithAttachments(text: string, attachments: Attachment[], hooks: AttachmentHooks): Promise<AttachmentSendResult> {
    if (!attachments.length) return (await this.send(text)) ? { ok: true } : { ok: false, message: 'Not sent.' }
    let sid: string
    try {
      sid = await this.ensureLive()
    } catch (error) {
      return { ok: false, message: errorText(error) }
    }
    const queued: string[] = []
    const parts: string[] = []
    for (const a of attachments) {
      hooks.onStatus(a.id, 'uploading')
      try {
        const up = await uploadAttachment(this.t, sid, a, hooks.io)
        queued.push(...up.imagePaths)
        parts.push(up.promptText)
        hooks.onStatus(a.id, 'done')
        if (a.kind === 'pdf' && up.pages === PDF_MAX_PAGES) this.set({ toast: `Only the first ${PDF_MAX_PAGES} pages of ${a.name} were read.` })
      } catch (error) {
        const message = error instanceof AttachmentError ? error.message : errorText(error)
        hooks.onStatus(a.id, 'failed', message)
        await detachImages(this.t, sid, queued)
        return { ok: false, failedId: a.id, message }
      }
    }
    const { state, id } = addUserMessage(this.view.transcript, displayText(text, attachments), { attachments: attachments.map(asLocalMedia) })
    this.setTranscript(state)
    try {
      const r = await this.t.request<{ status?: string }>('prompt.submit', this.p({ session_id: sid, text: composePrompt(text, parts) }), 60_000)
      this.setTranscript(markUserSent(this.view.transcript, id, true))
      this.userSent()
      if (r?.status === 'queued') this.set({ toast: 'The agent was busy. Your message runs next.' })
      return { ok: true }
    } catch (error) {
      await detachImages(this.t, sid, queued)
      this.setTranscript(markUserSent(this.view.transcript, id, false, errorText(error)))
      return { ok: false, message: errorText(error) }
    }
  }

  /** Steer the running turn (session.steer, AC-17). */
  async steer(text: string): Promise<SteerOutcome> {
    const body = text.trim()
    const sid = this.view.liveId
    if (!body || !sid) return 'rejected'
    try {
      const r = await this.t.request<{ status?: string }>('session.steer', this.p({ session_id: sid, text: body }))
      if (r?.status === 'rejected') {
        this.set({ toast: "Couldn't steer right now. Queue it instead." })
        return 'rejected'
      }
      this.setTranscript(addUserMessage(this.view.transcript, body, { steer: true }).state)
      this.set({ toast: 'Steer queued for next checkpoint' })
      this.userSent()
      return r?.status === 'redirected' ? 'steered' : 'queued'
    } catch (error) {
      this.set({ toast: `Steer failed: ${errorText(error)}` })
      return 'rejected'
    }
  }

  /** Stop (session.interrupt, AC-17). The turn ends "Stopped" via message.complete. */
  async interrupt(): Promise<void> {
    const sid = this.view.liveId
    if (!sid) return
    try {
      await this.t.request('session.interrupt', this.p({ session_id: sid }))
    } catch (error) {
      this.set({ toast: `Stop failed: ${errorText(error)}` })
    }
  }

  // ── queue (AC-18) ─────────────────────────────────────────────────────────

  enqueue(text: string): void {
    const body = text.trim()
    if (!body) return
    qcounter += 1
    this.set({ queue: [...this.view.queue, { id: `q${Date.now().toString(36)}${qcounter}`, text: body, queuedAt: Date.now() }] })
    if (!this.view.transcript.running) void this.drain()
  }

  removeQueued(id: string): void {
    this.set({ queue: this.view.queue.filter((q) => q.id !== id) })
  }

  /**
   * Submit the head of the queue once the turn is idle, with `queued: true` so the gateway runs
   * it as the next turn and never turns it into a live correction (session_auto_continue.py).
   */
  private async drain(): Promise<void> {
    if (this.draining || this.disposed) return
    const head = this.view.queue[0]
    if (!head || this.view.transcript.running) return
    this.draining = true
    try {
      this.set({ queue: this.view.queue.slice(1) })
      const { state, id } = addUserMessage(this.view.transcript, head.text)
      this.setTranscript(state)
      try {
        const sid = await this.ensureLive()
        await this.t.request('prompt.submit', this.p({ session_id: sid, text: head.text, queued: true }), 60_000)
        this.setTranscript(markUserSent(this.view.transcript, id, true))
        this.userSent()
      } catch (error) {
        this.setTranscript(markUserSent(this.view.transcript, id, false, errorText(error)))
        this.set({ queue: [head, ...this.view.queue] })
      }
    } finally {
      this.draining = false
    }
  }

  // ── session actions (AC-20, AC-20a) ───────────────────────────────────────

  async rename(title: string): Promise<{ ok: true } | { ok: false; message: string }> {
    const sid = this.view.liveId
    const name = title.trim()
    if (!sid || !name) return { ok: false, message: 'Type a title.' }
    try {
      const r = await this.t.request<{ title?: string }>('session.title', this.p({ session_id: sid, title: name }))
      this.setTranscript({ ...this.view.transcript, title: r?.title || name })
      return { ok: true }
    } catch (error) {
      const text = errorText(error)
      return { ok: false, message: /exist|in use|duplicate|conflict|unique/i.test(text) ? 'A session with this title already exists' : text }
    }
  }

  /** Branch into "<title> (branch)"; returns the new stored id. */
  async branch(): Promise<string> {
    const sid = await this.ensureLive()
    const base = this.view.transcript.title || 'Chat'
    const r = await this.t.request<{ stored_session_id?: string; session_id: string }>('session.branch', this.p({ session_id: sid, name: `${base} (branch)` }), 60_000)
    return r.stored_session_id || r.session_id
  }

  async setArchived(archived: boolean): Promise<void> {
    const stored = this.view.storedId
    if (!stored) return
    await this.t.request('session.archive', this.p({ session_id: stored, archived }))
  }

  /**
   * This chat only (` --session`), never the profile default (PRD 7). A switch the gateway
   * flags as expensive/risky comes back `confirm_required`; the caller confirms and retries.
   */
  async setModel(provider: string, model: string, confirmed = false): Promise<{ confirm?: string; warning?: string; deferred?: boolean }> {
    const sid = await this.ensureLive()
    const r = await this.t.request<{ confirm_required?: boolean; confirm_message?: string; warning?: string; deferred?: boolean; info?: { model?: string } }>(
      'config.set',
      this.p({ session_id: sid, key: 'model', value: `${model} --provider ${provider} --session`, ...(confirmed ? { confirm_expensive_model: true } : {}) })
    )
    if (r?.confirm_required) return { confirm: r.confirm_message || `Switch this chat to ${model}?` }
    this.setTranscript({ ...this.view.transcript, model: r?.info?.model || model })
    return { warning: r?.warning || undefined, deferred: !!r?.deferred }
  }

  async stopSubagent(subagentId: string): Promise<boolean> {
    const sid = this.view.liveId
    if (!sid) return false
    const r = await this.t.request<{ found?: boolean }>('subagent.interrupt', this.p({ session_id: sid, subagent_id: subagentId }))
    return !!r?.found
  }

  // ── autonomy (R-A3-1) ─────────────────────────────────────────────────────

  /** Apply what a slash command reported (session.info corrects it when the backend emits one). */
  applyAutonomy(change: AutonomyChange): void {
    const prev = this.view.transcript.autonomy
    const approvalMode = change.approvalMode ?? prev.approvalMode
    // Without approvals off, yolo comes from the session flag (or a --yolo process we can't change).
    const sessionYolo = change.sessionYolo ?? (prev.yolo && prev.approvalMode !== 'off')
    const yolo = approvalMode === 'off' || sessionYolo
    if (yolo === prev.yolo && approvalMode === prev.approvalMode) return
    this.setTranscript({ ...this.view.transcript, autonomy: { yolo, approvalMode } })
  }

  /**
   * The banner's Turn off: back to asking. No biometric (making things safer never asks).
   * approvals off → manual (profile-wide), then this session's yolo flag off. True when both
   * calls the state needed went through.
   */
  async autonomyOff(): Promise<boolean> {
    const sid = this.view.liveId
    if (!sid) return false
    let ok = true
    if (this.view.transcript.autonomy.approvalMode === 'off') {
      try {
        const r = await this.t.request<{ output?: string }>('slash.exec', this.p({ session_id: sid, command: 'approvals manual' }), 60_000)
        const mode = /Approval mode:\s*(manual|smart|off)\b/i.exec(r?.output ?? '')
        this.applyAutonomy({ approvalMode: mode ? mode[1].toLowerCase() : 'manual' })
        if (mode && mode[1].toLowerCase() === 'off') ok = false
      } catch {
        ok = false
      }
    }
    try {
      await this.t.request('config.set', this.p({ session_id: sid, key: 'yolo', value: 'off' }))
      this.applyAutonomy({ sessionYolo: false })
    } catch {
      ok = false
    }
    if (!ok) this.set({ toast: "Couldn't turn autonomy off. Try again, or use the desktop." })
    return ok
  }

  /** Local notice (slash output, errors) in the transcript. */
  notice(text: string, tone: 'info' | 'error' = 'info'): void {
    this.setTranscript(addNotice(this.view.transcript, text, tone))
  }

  /** The live id, creating the session if needed (slash commands need one). */
  liveSession(): Promise<string> {
    return this.ensureLive()
  }

  get transport(): ChatTransport {
    return this.t
  }
}
