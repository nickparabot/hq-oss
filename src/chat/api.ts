/**
 * Read-side gateway calls for the Chats tab (AC-10, AC-20, AC-20a, AC-20f). Every call names its
 * profile: one socket serves every profile on a backend (feasibility Q3).
 */
import { catalogEntries, parseCatalog, type SlashCatalog, type SlashEntry } from './slash'

export interface Rpc {
  request<T>(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T>
}

export interface ProfileSummary {
  name: string
  displayName: string
  description: string
  isDefault: boolean
  model: string
  /** Bot Mode's canonical chat, resolved by the backend from its title on every list call. */
  botChat: { id: string; title: string } | null
}

export type ProfileActivity = 'idle' | 'working' | 'waiting'

export interface SessionSummary {
  id: string
  title: string
  preview: string
  startedAt: number
  lastActive: number
  messageCount: number
  status?: string
  /**
   * What started the session (`SessionListRow.source`: hq, cli, telegram, webhook, cron…), kept
   * as sent. Undefined when the row has no `source` field at all. Only src/home/chat-kind.ts reads
   * it (where the row is listed, spec A.3).
   */
  source?: string
  /**
   * D9 (spec C.4, AC-P22): the lineage root id (`SessionListRow._lineage_root_id`) when the
   * gateway sends one. A compressed chat gets a new `id` but keeps this, so project membership
   * matches on `rootId ?? id`. Absent when the row has none.
   */
  rootId?: string
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

export async function listProfiles(rpc: Rpc): Promise<ProfileSummary[]> {
  const r = await rpc.request<{ profiles?: unknown[] }>('profiles.list', {})
  const rows = Array.isArray(r?.profiles) ? r.profiles : []
  const out: ProfileSummary[] = []
  for (const raw of rows) {
    const p = (raw ?? {}) as Record<string, unknown>
    const name = str(p.name)
    if (!name) continue
    const canon = (p.canonical_session ?? null) as Record<string, unknown> | null
    const botId = canon ? str(canon.resolved_id) || str(canon.id) : ''
    out.push({
      name,
      displayName: str(p.display_name) || name,
      description: str(p.description),
      isDefault: p.is_default === true,
      model: str(p.model),
      botChat: botId ? { id: botId, title: str(canon?.title) || str(canon?.root_title) || 'Bot Chat' } : null
    })
  }
  return out.sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.displayName.localeCompare(b.displayName))
}

/**
 * The page size for `session.list` (spec A.10, AC-C17): the gateway's own default. Automations and
 * Conversations share one per-profile window, so the larger page keeps older human chats in reach.
 */
export const SESSION_LIST_LIMIT = 200

/** Newest first; hidden (Bot Mode plumbing) rows are excluded by the backend by default. */
export async function listSessions(rpc: Rpc, profile: string, limit = SESSION_LIST_LIMIT): Promise<SessionSummary[]> {
  const params: Record<string, unknown> = { limit }
  if (profile) params.profile = profile
  const r = await rpc.request<{ sessions?: unknown[] }>('session.list', params)
  const rows = Array.isArray(r?.sessions) ? r.sessions : []
  return rows
    .map((raw) => {
      const s = (raw ?? {}) as Record<string, unknown>
      const startedAt = num(s.started_at)
      const row: SessionSummary = {
        id: str(s.resolved_id) || str(s.id),
        title: str(s.title),
        preview: str(s.preview),
        startedAt,
        lastActive: num(s.last_active) || startedAt,
        messageCount: num(s.live_message_count) || num(s.message_count)
      }
      // Missing stays missing (undefined); a non-string reads as empty. Both are Automations.
      if ('source' in s) row.source = str(s.source)
      const root = str(s._lineage_root_id)
      if (root) row.rootId = root
      return row
    })
    .filter((s) => s.id)
    .sort((a, b) => b.lastActive - a.lastActive)
}

/**
 * Live state per stored session (session.active_list), for the agent faces and row badges.
 *
 * The gateway answers with EVERY live session in its process: it ignores `profile` and its rows
 * carry no profile field (hermes-agent tui_gateway/methods_session.py, SessionActiveItem). So
 * this takes no profile on purpose; call it once and attribute rows yourself (home/model.ts
 * attributeLive). Passing a profile here once made every face show every agent's state (D7b).
 */
export async function liveStatuses(rpc: Rpc): Promise<Map<string, string>> {
  const r = await rpc.request<{ sessions?: unknown[] }>('session.active_list', {})
  const map = new Map<string, string>()
  for (const raw of Array.isArray(r?.sessions) ? r.sessions : []) {
    const s = (raw ?? {}) as Record<string, unknown>
    const id = str(s.session_key) || str(s.id)
    if (id) map.set(id, str(s.status))
  }
  return map
}

/** A live status that means the agent is busy on a turn. */
export function isWorkingStatus(s: string): boolean {
  return s === 'working' || s === 'streaming' || s === 'starting' || s === 'resuming'
}

export function activityOf(statuses: Iterable<string>): ProfileActivity {
  let working = false
  for (const s of statuses) {
    if (s === 'waiting') return 'waiting'
    if (isWorkingStatus(s)) working = true
  }
  return working ? 'working' : 'idle'
}

export function matchesQuery(s: SessionSummary, query: string): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  return s.title.toLowerCase().includes(q) || s.id.toLowerCase().includes(q) || s.preview.toLowerCase().includes(q)
}

export interface ModelChoice {
  provider: string
  providerName: string
  model: string
  current: boolean
}

export async function modelChoices(rpc: Rpc, profile: string, sessionId: string | null): Promise<ModelChoice[]> {
  const params: Record<string, unknown> = {}
  if (profile) params.profile = profile
  if (sessionId) params.session_id = sessionId
  const r = await rpc.request<{ providers?: unknown[]; model?: string; provider?: string }>('model.options', params, 30_000)
  const out: ModelChoice[] = []
  for (const raw of Array.isArray(r?.providers) ? r.providers : []) {
    const p = (raw ?? {}) as Record<string, unknown>
    if (p.authenticated === false) continue
    const slug = str(p.slug)
    const models = Array.isArray(p.featured_models) && p.featured_models.length ? p.featured_models : Array.isArray(p.models) ? p.models : []
    for (const m of models.slice(0, 30)) {
      if (typeof m !== 'string' || !m) continue
      out.push({ provider: slug, providerName: str(p.name) || slug, model: m, current: m === r?.model && slug === r?.provider })
    }
  }
  return out
}

/** The backend's slash catalog: composer suggestions plus the dispatch allowlist (slashPolicy). */
export async function slashCatalog(rpc: Rpc, profile: string, sessionId: string | null): Promise<{ entries: SlashEntry[]; catalog: SlashCatalog }> {
  const params: Record<string, unknown> = {}
  if (profile) params.profile = profile
  if (sessionId) params.session_id = sessionId
  const raw = await rpc.request<unknown>('commands.catalog', params, 30_000)
  return { entries: catalogEntries(raw), catalog: parseCatalog(raw) }
}
