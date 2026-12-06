/**
 * Device-authenticated calls to one paired backend (docs/protocol/pairing.md §4-§8).
 *
 * Every request carries a freshly minted hq-device+jwt (<=60 s, single-use jti): tokens are never
 * cached or stored. Only the routes the HQ edge allowlist admits are used here.
 */
import { WS_SUBPROTOCOL, WS_TICKET_PREFIX } from '../proof/runtime-proof'
import { aliasFor, type DeviceKeyBackend } from '../pairing/key-api'
import { buildDeviceToken } from '../pairing/protocol'
import type { BackendRecord } from './store'
import {
  MAX_MEDIA_MANIFEST_BYTES,
  MEDIA_CHUNK_BYTES,
  MEDIA_ID,
  MEDIA_SESSION_ID,
  parseContentRange,
  parseMediaManifest,
  rangeHeader,
  type MediaChunk,
  type MediaManifest
} from '../media/wire'

export const API = {
  redeem: '/api/plugins/hq/pair/redeem',
  capabilities: '/api/plugins/hq/capabilities',
  devices: '/api/plugins/hq/devices',
  wsTicket: '/api/auth/ws-ticket',
  ws: '/api/ws',
  /** Stock Kanban plugin (Inbox v0, D-8). All on the edge allowlist (dev-backend/00-hq-allowlist.caddy). */
  kanban: '/api/plugins/kanban',
  /** Profile list over REST for a background backend (A7, AC-10). On the edge allowlist. */
  profileSessions: '/api/profiles/sessions',
  /**
   * Relay voice (AC-31, AC-32, feasibility §5): the backend transcribes and speaks with its own
   * provider keys. The audio voice-config route (which hands a provider key to the client) is never
   * called (AC-34, SR-1, SR-30) and the edge returns 404 for it anyway.
   */
  audioTranscribe: '/api/audio/transcribe',
  audioSpeak: '/api/audio/speak',
  /**
   * A6 push (docs/protocol/connector-push.md). `inbox` and `events/<e>` are on the edge allowlist
   * (addendum-1 row 2); `push/registration` is being added by Security (t_18df35cb).
   */
  inbox: '/api/plugins/hq/inbox',
  events: '/api/plugins/hq/events',
  pushRegistration: '/api/plugins/hq/push/registration',
  /** A8 Ops tab (docs/protocol/connector-briefs.md, C3 integrations). All GET, read-only (R6). */
  briefs: '/api/plugins/hq/briefs',
  githubPrs: '/api/plugins/hq/integrations/github/prs',
  deployApps: '/api/plugins/hq/integrations/deploy/apps',
  /**
   * M1 agent media (R-MEDIA-1; allowlist v1.4 §2e): `sessions/<sid>/media` (manifest) and
   * `media/<med_id>` (content, one Range, at most 8 MiB). Files are named by opaque id only.
   */
  sessions: '/api/plugins/hq/sessions',
  media: '/api/plugins/hq/media',
  /**
   * D9 HQ Projects (HQ v2 chats spec Part C, C.7). Owner-scoped on the connector (HQ-RS-7). The
   * edge rows (AC-P11) are Anton's PR; until they land these answer 404 at the edge and the app
   * treats Projects as unavailable.
   */
  projects: '/api/plugins/hq/projects',
  /**
   * 1a blocking questions (spec §4; connector routes_questions.py). `questions/<id>/answer` is the
   * only resolve path for a parked card, and it needs the decision record first (AC-26).
   */
  questions: '/api/plugins/hq/questions',
  /**
   * Offer cards (spec 2026-11-12-hq-offer-card-spec §8.1; connector routes_offers.py). `offers`
   * is the open/snoozed list; the only resolve path is `POST offers/<id>/answer`, which needs the
   * decision record first. An offer approves nothing and skips no gate (O-4, O-13).
   */
  offers: '/api/plugins/hq/offers',
  decisions: '/api/plugins/hq/decisions'
} as const

/** 1a: the connector's question id shape (`q_` + 20 url-safe chars, routes_questions.py). */
export const QUESTION_ID = /^q_[A-Za-z0-9_-]{16,32}$/
/** Offers: the connector's offer id shape (`off_` + 16 url-safe chars, offers.py OFFER_ID_RE). */
export const OFFER_ID = /^off_[A-Za-z0-9_-]{16}$/
/** D9: the connector's project id shape (spec C.3, HQ-RS-14; also the edge's path regexp). */
export const PROJECT_ID = /^prj_[A-Za-z0-9_-]{22}$/
/** `GET projects` holds at most 100 projects and 2,000 members; `…/chats` at most 200 rows. */
export const MAX_PROJECTS_BYTES = 512 * 1024
export const MAX_PROJECT_CHATS_BYTES = 512 * 1024

/** A8 response caps (SR-10). A brief body is at most 128 KiB on the connector (briefs.py). */
export const MAX_BRIEFS_BYTES = 256 * 1024
export const MAX_BRIEF_BYTES = 512 * 1024
export const MAX_OPS_BYTES = 512 * 1024
const BRIEF_ID = /^brf_[A-Za-z0-9_-]{16,32}$/
const GH_SEG = /^[A-Za-z0-9_.-]{1,100}$/
const APP_ID = /^[a-z0-9][a-z0-9_.-]{0,63}$/

/** A backend's open items (`GET inbox`, up to 200 items with ids only) and one event. */
export const MAX_INBOX_BYTES = 512 * 1024
const EVENT_ID = /^[A-Za-z0-9_-]{8,64}$/

/** AC-31: the backend's own cap on a recording (audio.py `_MAX_TRANSCRIPTION_UPLOAD_BYTES`). */
export const MAX_RECORDING_BYTES = 25 * 1024 * 1024
/** A transcript reply is a few KB; anything this big is not one (SR-10). */
export const MAX_TRANSCRIPT_RESPONSE_BYTES = 256 * 1024
/** A spoken reply as a base64 data URL in JSON (SR-10). ~12 MB of audio, minutes of speech. */
export const MAX_SPEECH_RESPONSE_BYTES = 16 * 1024 * 1024
/** Text sent to /api/audio/speak per call (the edge caps that POST body at 256 KB). */
export const SPEAK_MAX_CHARS = 4000
const SPEECH_MIME = new Set(['audio/mpeg', 'audio/ogg', 'audio/wav', 'audio/flac'])
const PROFILE = /^[A-Za-z0-9_-]{1,64}$/

export interface Speech {
  mime: string
  base64: string
}

function profileQuery(profile: string): string {
  if (!profile) return ''
  if (!PROFILE.test(profile)) throw new Error('bad profile name')
  return `?profile=${profile}`
}

function base64Bytes(b64: string): number {
  const pad = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0
  return Math.floor((b64.length * 3) / 4) - pad
}

/** Strict standard base64 (no whitespace), checked in a loop: no regex over megabytes. */
export function isBase64(s: string): boolean {
  const n = s.length
  if (!n || n % 4 !== 0) return false
  let pad = 0
  if (s.charCodeAt(n - 1) === 61) pad = s.charCodeAt(n - 2) === 61 ? 2 : 1
  for (let i = 0; i < n - pad; i += 1) {
    const c = s.charCodeAt(i)
    const ok = (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 43 || c === 47
    if (!ok) return false
  }
  return true
}

/** Kanban board slugs and task ids as the allowlist admits them. */
const KANBAN_ID = /^[A-Za-z0-9_-]{1,64}$/
/** Response caps for Kanban reads (SR-10): a whole board is the biggest thing the Inbox parses. */
export const MAX_BOARD_BYTES = 4 * 1024 * 1024
export const MAX_TASK_BYTES = 1024 * 1024
/** The worker log shown behind Details (AC-48): its last 64 KiB. */
export const KANBAN_LOG_TAIL = 64 * 1024

/** WebSocket close code the connector uses for "this device was revoked" (pairing.md §7). */
export const CLOSE_REVOKED = 4403

export interface HttpResponse {
  ok: boolean
  status: number
  headers?: { get(name: string): string | null }
  text(): Promise<string>
  /** Binary bodies (M1 media chunks). React Native's fetch has it. */
  arrayBuffer?(): Promise<ArrayBuffer>
}

/**
 * SR-10 (Security A2 review N-10): the most a backend reply may be. The A2 routes answer in a
 * few hundred bytes; 256 KiB leaves room for a long devices list. A3's chat and attachments get
 * their own (streamed) limits.
 */
export const MAX_RESPONSE_BYTES = 256 * 1024

export class ResponseTooLargeError extends Error {
  constructor() {
    super(`response larger than ${MAX_RESPONSE_BYTES} bytes`)
    this.name = 'ResponseTooLargeError'
  }
}

function utf8Length(text: string): number {
  let n = 0
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i)
    if (c < 0x80) n += 1
    else if (c < 0x800) n += 2
    else if (c >= 0xd800 && c <= 0xdbff) {
      n += 4
      i += 1
    } else n += 3
  }
  return n
}

/**
 * Parse a JSON reply, refusing one over `max` bytes: first on Content-Length (before reading),
 * then on the body itself. React Native's fetch buffers the whole body before text() resolves, so
 * this bounds what is parsed and kept, not the transfer; streaming limits come with A3.
 * An empty body is null.
 */
export async function readJson(res: HttpResponse, max = MAX_RESPONSE_BYTES): Promise<unknown> {
  const declared = Number(res.headers?.get('content-length') ?? '')
  if (Number.isFinite(declared) && declared > max) throw new ResponseTooLargeError()
  const text = await res.text()
  if (text.length > max || utf8Length(text) > max) throw new ResponseTooLargeError()
  return text === '' ? null : (JSON.parse(text) as unknown)
}
export type HttpFetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<HttpResponse>

export class BackendHttpError extends Error {
  readonly status: number
  readonly code: string
  constructor(status: number, code: string) {
    super(code ? `HTTP ${status} (${code})` : `HTTP ${status}`)
    this.name = 'BackendHttpError'
    this.status = status
    this.code = code
  }
}

export interface DeviceSummary {
  id: string
  label: string
  status: 'pending' | 'active' | 'revoked'
  profile: string
  created_at: number
  confirmed_at: number | null
  last_seen: number | null
  revoked_at: number | null
  key_fingerprint: string
  current: boolean
  /** Visas only (pairing.md 10.7): "owner" | "staff" | "viewer"; absent for CLI-paired phones. */
  role?: 'owner' | 'staff' | 'viewer' | null
  /** A pending Visa phone: who it waits for, and its deadline (AC-104 countdown). */
  approver?: 'ops' | 'owner' | 'recovery' | null
  pending_until?: number | null
}

export interface IntegrationsSummary {
  github?: { enabled?: boolean; repos?: string[] }
  deploy?: { enabled?: boolean; provider?: string | null; apps?: { name: string; environment: string }[] }
  read_only?: boolean
}

export interface Capabilities {
  connector?: { name?: string; version?: string; enabled?: boolean }
  hermes?: { version?: string; supported_range?: string; in_range?: boolean | null }
  auth?: { providers?: string[]; scope?: string; deployment?: string; public_origin?: string }
  self_check?: { ok?: boolean; findings?: { level?: string; code?: string; message?: string }[] }
  session?: { device_id?: string | null; provider?: string | null }
  /** C3: read-only integrations this backend has on (never a URL, token or path). */
  integrations?: IntegrationsSummary
  /** C3: the app's gateway contract pin vs the Hermes the backend runs (AC-63). */
  contract?: {
    pinned_tag?: string | null
    app_contract_hash?: string | null
    backend?: { available?: boolean; match?: boolean | null; drift?: string[] }
  }
  /**
   * `briefs` is the feed's size (A8, AC-53); `media` is the M1 feature object (read it with
   * `parseMediaFeature`, src/media/wire.ts); the rest are on/off.
   */
  features?: Record<string, boolean | number | Record<string, unknown>>
}

export interface ClientDeps {
  keys: DeviceKeyBackend
  fetch: HttpFetch
  /** Seconds since the epoch. */
  nowSeconds?: () => number
}

async function errorCode(res: HttpResponse): Promise<string> {
  try {
    const body = (await readJson(res)) as { error?: unknown } | null
    return typeof body?.error === 'string' ? body.error.slice(0, 64) : ''
  } catch {
    return ''
  }
}

// No TS parameter properties in src/pairing and src/backends: the Node harness
// (connector/tests/app-client) runs these files with type stripping only.
export class DeviceClient {
  readonly backend: Pick<BackendRecord, 'id' | 'origin' | 'deviceId'>
  private readonly deps: ClientDeps
  constructor(backend: Pick<BackendRecord, 'id' | 'origin' | 'deviceId'>, deps: ClientDeps) {
    this.backend = backend
    this.deps = deps
  }

  /** A fresh single-use device token. Never log or store it. */
  async token(): Promise<string> {
    const { keys } = this.deps
    const now = this.deps.nowSeconds?.() ?? Math.floor(Date.now() / 1000)
    const alias = aliasFor('transport', this.backend.id)
    return buildDeviceToken(
      { deviceId: this.backend.deviceId, origin: this.backend.origin, jti: keys.randomBytes(16), now },
      (input) => keys.sign(alias, input)
    )
  }

  private async call<T>(method: string, path: string, body?: unknown, max = MAX_RESPONSE_BYTES): Promise<T> {
    const headers: Record<string, string> = { Authorization: `Bearer ${await this.token()}` }
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    const res = await this.deps.fetch(`${this.backend.origin}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body)
    })
    if (!res.ok) throw new BackendHttpError(res.status, await errorCode(res))
    return (await readJson(res, max)) as T
  }

  capabilities(): Promise<Capabilities> {
    return this.call('GET', API.capabilities)
  }

  async devices(): Promise<DeviceSummary[]> {
    const r = await this.call<{ devices?: DeviceSummary[] }>('GET', API.devices)
    return Array.isArray(r.devices) ? r.devices : []
  }

  revoke(deviceId: string): Promise<unknown> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(deviceId)) throw new Error('bad device id')
    return this.call('DELETE', `${API.devices}/${deviceId}`)
  }

  async wsTicket(): Promise<string> {
    const r = await this.call<{ ticket?: unknown }>('POST', API.wsTicket, {})
    if (typeof r.ticket !== 'string' || !/^[A-Za-z0-9_-]{32,64}$/.test(r.ticket)) throw new Error('no well-formed ticket')
    return r.ticket
  }

  // ---- Kanban (Inbox v0). Board and task ids are checked against the allowlist's own shapes.

  kanbanBoards(): Promise<unknown> {
    return this.call('GET', `${API.kanban}/boards`)
  }

  kanbanBoard(board: string): Promise<unknown> {
    return this.call('GET', `${API.kanban}/board${boardQuery(board)}`, undefined, MAX_BOARD_BYTES)
  }

  kanbanTask(board: string, taskId: string): Promise<unknown> {
    return this.call('GET', `${API.kanban}/tasks/${kanbanId(taskId)}${boardQuery(board)}`, undefined, MAX_TASK_BYTES)
  }

  kanbanComment(board: string, taskId: string, body: string, author: string): Promise<unknown> {
    return this.call('POST', `${API.kanban}/tasks/${kanbanId(taskId)}/comments${boardQuery(board)}`, { body, author })
  }

  /** blocked → ready goes through the plugin's unblock_task (stock PATCH semantics). */
  kanbanUnblock(board: string, taskId: string): Promise<unknown> {
    return this.call('PATCH', `${API.kanban}/tasks/${kanbanId(taskId)}${boardQuery(board)}`, { status: 'ready' })
  }

  /** The worker log's last `tail` bytes (Board card detail → Details, AC-48). */
  kanbanLog(board: string, taskId: string, tail = KANBAN_LOG_TAIL): Promise<unknown> {
    const n = Math.max(1, Math.min(KANBAN_LOG_TAIL, Math.floor(tail)))
    const q = `?tail=${n}${board ? `&board=${kanbanId(board)}` : ''}`
    return this.call('GET', `${API.kanban}/tasks/${kanbanId(taskId)}/log${q}`, undefined, MAX_TASK_BYTES)
  }

  /**
   * Profile names over REST, for a backend with no socket open (AC-10 `profile · backend`):
   * `limit=0` returns no sessions, only the per-profile totals.
   */
  async profileNames(): Promise<string[]> {
    const r = await this.call<{ profile_totals?: unknown } | null>('GET', `${API.profileSessions}?limit=0`)
    const totals = r?.profile_totals
    if (!totals || typeof totals !== 'object' || Array.isArray(totals)) return []
    return Object.keys(totals)
      .filter((n) => PROFILE.test(n))
      .slice(0, 200)
  }

  // ---- Relay voice (AC-31..AC-34). Audio and text go to this backend only; no provider keys.

  /**
   * Speech to text on the backend. Returns the transcript ('' when the backend heard nothing);
   * the caller puts it in the composer and never sends it automatically (AC-31).
   */
  async transcribe(audioBase64: string, mime: string, profile: string): Promise<string> {
    const type = mime.split(';')[0].trim().toLowerCase()
    if (!/^audio\/[a-z0-9.+-]{1,32}$/.test(type)) throw new Error('not an audio recording')
    if (!audioBase64 || base64Bytes(audioBase64) > MAX_RECORDING_BYTES) throw new Error('recording too large')
    const r = await this.call<{ ok?: unknown; transcript?: unknown } | null>(
      'POST',
      `${API.audioTranscribe}${profileQuery(profile)}`,
      { data_url: `data:${type};base64,${audioBase64}`, mime_type: type },
      MAX_TRANSCRIPT_RESPONSE_BYTES
    )
    if (!r || r.ok !== true || typeof r.transcript !== 'string') throw new Error('no transcript in the reply')
    return r.transcript.trim()
  }

  /** Text to speech on the backend (AC-32). The reply is checked for size, type and encoding. */
  async speak(text: string, profile: string): Promise<Speech> {
    const body = text.trim().slice(0, SPEAK_MAX_CHARS)
    if (!body) throw new Error('nothing to say')
    const r = await this.call<{ ok?: unknown; data_url?: unknown } | null>('POST', `${API.audioSpeak}${profileQuery(profile)}`, { text: body }, MAX_SPEECH_RESPONSE_BYTES)
    const url = typeof r?.data_url === 'string' ? r.data_url : ''
    const comma = url.indexOf(',')
    const header = comma > 0 ? url.slice(0, comma) : ''
    const m = /^data:([a-z]+\/[a-z0-9.+-]+);base64$/.exec(header)
    if (r?.ok !== true || !m || !SPEECH_MIME.has(m[1])) throw new Error('the backend sent no playable audio')
    const base64 = url.slice(comma + 1)
    if (!isBase64(base64)) throw new Error('the backend sent no playable audio')
    return { mime: m[1], base64 }
  }

  // ---- Push (A6, PRD S8). Ids and counts only; the token is sent to this backend and nowhere else.

  /** The push's fetch target (SR-15, AC-39a). 404 `event_gone` when pruned or unknown (AC-41). */
  event(eventId: string): Promise<unknown> {
    if (!EVENT_ID.test(eventId)) throw new Error('bad event id')
    return this.call('GET', `${API.events}/${eventId}`)
  }

  /** Every open item on this backend (AC-21 for a background backend). */
  inbox(): Promise<unknown> {
    return this.call('GET', API.inbox, undefined, MAX_INBOX_BYTES)
  }

  // ---- 1a blocking questions (spec §4; the connector's questions routes) ----------------------
  // A card parked on a question is answered only here: record the decision (AC-26), then deliver
  // the answer. There is no approve, no unblock and no comment path for a question in the app.

  /** The open questions the Inbox pins (no countdown: a question never expires). */
  questions(): Promise<unknown> {
    return this.call('GET', API.questions, undefined, MAX_INBOX_BYTES)
  }

  question(questionId: string): Promise<unknown> {
    if (!QUESTION_ID.test(questionId)) throw new Error('bad question id')
    return this.call('GET', `${API.questions}/${questionId}`)
  }

  recordDecision(body: Record<string, unknown>): Promise<unknown> {
    return this.call('POST', API.decisions, body)
  }

  answerQuestion(questionId: string, body: Record<string, unknown>): Promise<unknown> {
    if (!QUESTION_ID.test(questionId)) throw new Error('bad question id')
    return this.call('POST', `${API.questions}/${questionId}/answer`, body)
  }

  // ---- Offer cards (spec §8.1; the connector's offers routes). Accept starts work; it approves
  // nothing and reaches no merge/deploy/publish/spend path (O-4, O-13).

  /** The open and snoozed offers the Inbox pins (newest last; the group orders them). */
  offers(): Promise<unknown> {
    return this.call('GET', API.offers, undefined, MAX_INBOX_BYTES)
  }

  offer(offerId: string): Promise<unknown> {
    if (!OFFER_ID.test(offerId)) throw new Error('bad offer id')
    return this.call('GET', `${API.offers}/${offerId}`)
  }

  answerOffer(offerId: string, body: Record<string, unknown>): Promise<unknown> {
    if (!OFFER_ID.test(offerId)) throw new Error('bad offer id')
    return this.call('POST', `${API.offers}/${offerId}/answer`, body)
  }

  /** Hand this phone's push token to this backend (never to the relay). */
  pushRegister(body: { token: string; platform: 'fcm' | 'apns'; channels: string[] }): Promise<unknown> {
    return this.call('POST', API.pushRegistration, body)
  }

  pushUnregister(): Promise<unknown> {
    return this.call('DELETE', API.pushRegistration)
  }

  // ---- Ops tab (A8, PRD S9). Read-only; nothing here can merge or deploy (R6).

  /** Newest 30 brief summaries (no bodies) and the feed size. */
  briefs(): Promise<unknown> {
    return this.call('GET', API.briefs, undefined, MAX_BRIEFS_BYTES)
  }

  brief(id: string): Promise<unknown> {
    if (!BRIEF_ID.test(id)) throw new Error('bad brief id')
    return this.call('GET', `${API.briefs}/${id}`, undefined, MAX_BRIEF_BYTES)
  }

  githubPrs(): Promise<unknown> {
    return this.call('GET', API.githubPrs, undefined, MAX_OPS_BYTES)
  }

  githubPr(repo: string, num: number): Promise<unknown> {
    const [owner, name, extra] = repo.split('/')
    if (extra !== undefined || !GH_SEG.test(owner ?? '') || !GH_SEG.test(name ?? '') || !Number.isInteger(num) || num < 1) throw new Error('bad pull request')
    return this.call('GET', `${API.githubPrs}/${owner}/${name}/${num}`, undefined, MAX_OPS_BYTES)
  }

  deployApps(): Promise<unknown> {
    return this.call('GET', API.deployApps, undefined, MAX_OPS_BYTES)
  }

  deployApp(app: string): Promise<unknown> {
    if (!APP_ID.test(app)) throw new Error('bad app name')
    return this.call('GET', `${API.deployApps}/${app}`, undefined, MAX_OPS_BYTES)
  }

  // ---- D9 HQ Projects (spec Part C, C.7). The phone sends ids, its own project fields and a
  // cursor it received, never a guessed cursor. The only path it ever sends is a `folder_path`
  // picked from `projectFolders()` (D9b, HQ-RS-8); the connector re-checks it (A-7).

  projects(includeArchived = false): Promise<unknown> {
    return this.call('GET', `${API.projects}${includeArchived ? '?include_archived=1' : ''}`, undefined, MAX_PROJECTS_BYTES)
  }

  createProject(body: { client_ref: string; name: string; emoji?: string; color?: string }): Promise<unknown> {
    return this.call('POST', API.projects, body)
  }

  /** D9b: the folders the operator's roots allow (`{roots, folders}`). Pinned devices get 403. */
  projectFolders(): Promise<unknown> {
    return this.call('GET', `${API.projects}/folders`, undefined, MAX_PROJECTS_BYTES)
  }

  updateProject(id: string, body: { if_rev: number; name?: string; emoji?: string; color?: string; archived?: boolean; folder_path?: string | null }): Promise<unknown> {
    if (!PROJECT_ID.test(id)) throw new Error('bad project id')
    return this.call('PATCH', `${API.projects}/${id}`, body)
  }

  deleteProject(id: string): Promise<unknown> {
    if (!PROJECT_ID.test(id)) throw new Error('bad project id')
    return this.call('DELETE', `${API.projects}/${id}`)
  }

  setMembership(body: { kind: 'session'; profile: string; member_id: string; project_id: string | null }): Promise<unknown> {
    if (body.project_id !== null && !PROJECT_ID.test(body.project_id)) throw new Error('bad project id')
    return this.call('POST', `${API.projects}/membership`, body)
  }

  /** `before` is only ever a `next` this backend returned (HQ-RS-14: an opaque, signed cursor). */
  projectChats(id: string, opts: { limit?: number; before?: string | null; includeArchived?: boolean } = {}): Promise<unknown> {
    if (!PROJECT_ID.test(id)) throw new Error('bad project id')
    const q: string[] = []
    if (opts.limit) q.push(`limit=${Math.max(1, Math.min(200, Math.floor(opts.limit)))}`)
    if (opts.before) q.push(`before=${encodeURIComponent(opts.before)}`)
    if (opts.includeArchived) q.push('include_archived=1')
    return this.call('GET', `${API.projects}/${id}/chats${q.length ? `?${q.join('&')}` : ''}`, undefined, MAX_PROJECT_CHATS_BYTES)
  }

  // ---- M1 agent media (R-MEDIA-1). Opaque ids only: no path, URL or file name is ever sent.

  /** The files the agent delivered in `sessionId`, with ids minted for this phone (24 h). */
  async mediaManifest(sessionId: string, profile: string, cursor = 0): Promise<MediaManifest> {
    if (!MEDIA_SESSION_ID.test(sessionId)) throw new Error('bad session id')
    if (!Number.isInteger(cursor) || cursor < 0) throw new Error('bad cursor')
    const q = [profile ? profileQuery(profile).slice(1) : '', cursor ? `cursor=${cursor}` : ''].filter(Boolean).join('&')
    const raw = await this.call('GET', `${API.sessions}/${sessionId}/media${q ? `?${q}` : ''}`, undefined, MAX_MEDIA_MANIFEST_BYTES)
    const manifest = parseMediaManifest(raw)
    if (!manifest || manifest.sessionId !== sessionId) throw new Error('not a media manifest')
    return manifest
  }

  /**
   * One content response for `mediaId`: the whole file when it is at most 8 MiB and no range is
   * given, else `[start, end]` (the server clamps to 8 MiB; read `end` from the result). Each call
   * is a fresh device token, so a revoke stops a download at the next chunk (SR-M-12).
   * `ifRange` is the manifest etag: a changed file then answers with the whole file, never a mix.
   */
  async mediaChunk(mediaId: string, range?: { start: number; end?: number }, ifRange?: string): Promise<MediaChunk> {
    if (!MEDIA_ID.test(mediaId)) throw new Error('bad media id')
    const headers: Record<string, string> = { Authorization: `Bearer ${await this.token()}` }
    if (range) headers.Range = rangeHeader(range.start, range.end)
    if (range && ifRange) headers['If-Range'] = ifRange
    const res = await this.deps.fetch(`${this.backend.origin}${API.media}/${mediaId}`, { method: 'GET', headers })
    if (!res.ok || (res.status !== 200 && res.status !== 206)) throw new BackendHttpError(res.status, await errorCode(res))
    const declared = Number(res.headers?.get('content-length') ?? '')
    if (Number.isFinite(declared) && declared > MEDIA_CHUNK_BYTES) throw new ResponseTooLargeError()
    if (!res.arrayBuffer) throw new Error('binary bodies are not supported by this fetch')
    const bytes = new Uint8Array(await res.arrayBuffer())
    if (bytes.byteLength > MEDIA_CHUNK_BYTES) throw new ResponseTooLargeError()
    const etag = res.headers?.get('etag') ?? ''
    const mime = (res.headers?.get('content-type') ?? '').trim()
    if (res.status === 206) {
      const cr = parseContentRange(res.headers?.get('content-range'))
      if (!cr || (range && cr.start !== range.start) || cr.end - cr.start + 1 !== bytes.byteLength) throw new Error('Content-Range does not match the body')
      return { status: 206, bytes, ...cr, etag, mime }
    }
    return { status: 200, bytes, start: 0, end: bytes.byteLength - 1, total: bytes.byteLength, etag, mime }
  }

  wsUrl(): string {
    return `${this.backend.origin.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:')}${API.ws}`
  }

  /** Subprotocols for /api/ws: the ticket rides Sec-WebSocket-Protocol, never the URL (SR-9). */
  static wsProtocols(ticket: string): string[] {
    return [WS_SUBPROTOCOL, `${WS_TICKET_PREFIX}${ticket}`]
  }
}

function kanbanId(id: string): string {
  if (!KANBAN_ID.test(id)) throw new Error('bad kanban id')
  return id
}

function boardQuery(board: string): string {
  return board ? `?board=${kanbanId(board)}` : ''
}

export interface PollOptions {
  intervalMs?: number
  timeoutMs?: number
  sleep?: (ms: number) => Promise<void>
  nowMs?: () => number
  isCancelled?: () => boolean
}

export type ActivationResult = 'active' | 'timeout' | 'cancelled'

/**
 * Pending-device polling (pairing.md §5): capabilities every 2.5 s; the first 200 means active.
 * 401 = still pending (or denied: a denied device never becomes active). Gives up after 5 min.
 */
export async function waitForActivation(client: DeviceClient, opts: PollOptions = {}): Promise<ActivationResult> {
  const interval = opts.intervalMs ?? 2500
  const timeout = opts.timeoutMs ?? 300_000
  const nowMs = opts.nowMs ?? (() => Date.now())
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const deadline = nowMs() + timeout
  while (nowMs() < deadline) {
    if (opts.isCancelled?.()) return 'cancelled'
    try {
      await client.capabilities()
      return 'active'
    } catch {
      // 401 = still pending. Network blips and 429/5xx are retried too, until the deadline.
    }
    await sleep(interval)
  }
  return 'timeout'
}
