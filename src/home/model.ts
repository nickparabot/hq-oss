/**
 * Home's pure model (PRD v1.3 §4, AC-20): the merged chat list across profiles, and the per-agent
 * waiting counts for the pinned agent row. Unit-tested in model.test.ts.
 */
import type { SessionSummary } from '../chat/api'

/** A chat row, tagged with the profile it belongs to (opening and archiving name the profile). */
export interface HomeSession extends SessionSummary {
  profile: string
}

/**
 * Every profile's sessions in one list, newest first (AC-20, "All agents"). A session id seen under
 * two profiles (it shouldn't happen) is listed once, under the first profile that returned it.
 */
export function mergeSessions(lists: readonly { profile: string; rows: readonly SessionSummary[] }[]): HomeSession[] {
  const seen = new Set<string>()
  const out: HomeSession[] = []
  for (const { profile, rows } of lists) {
    for (const r of rows) {
      if (seen.has(r.id)) continue
      seen.add(r.id)
      out.push({ ...r, profile })
    }
  }
  return out.sort((a, b) => b.lastActive - a.lastActive || a.id.localeCompare(b.id))
}

/** How many of a profile's live sessions are waiting on you (the agent face's badge). */
export function waitingCount(statuses: Iterable<string>): number {
  let n = 0
  for (const s of statuses) if (s === 'waiting') n += 1
  return n
}

/**
 * Split the backend's live sessions by profile (D7b). `session.active_list` returns every live
 * session in the gateway process with no profile on its rows, so each one is matched by its stored
 * id: first against `owners` (stored ids from each profile's `session.list`, which does honour
 * `profile`), then against `known` (chats this phone created or opened in this app run, for a
 * brand-new session `session.list` does not have yet). A session neither knows about is returned
 * as unattributed and counts for no face: never smear one agent's state across all of them.
 */
export function attributeLive(
  live: ReadonlyMap<string, string>,
  owners: ReadonlyMap<string, string>,
  known: ReadonlyMap<string, string> = new Map()
): { byProfile: Map<string, string[]>; unattributed: string[] } {
  const byProfile = new Map<string, string[]>()
  const unattributed: string[] = []
  for (const [id, status] of live) {
    const profile = owners.get(id) ?? known.get(id)
    if (!profile) {
      unattributed.push(id)
      continue
    }
    const list = byProfile.get(profile)
    if (list) list.push(status)
    else byProfile.set(profile, [status])
  }
  return { byProfile, unattributed }
}

/** stored session id -> profile, from each profile's session list (first profile wins, as in mergeSessions). */
export function ownersOf(lists: readonly { profile: string; rows: readonly SessionSummary[] }[]): Map<string, string> {
  const out = new Map<string, string>()
  for (const { profile, rows } of lists) for (const r of rows) if (!out.has(r.id)) out.set(r.id, profile)
  return out
}

/** "just now", "5 min ago", "3 h ago", "2 d ago", then the date (unchanged from the Chats tab). */
export function agoText(seconds: number, nowMs: number = Date.now()): string {
  if (!seconds) return ''
  const d = Math.max(0, nowMs / 1000 - seconds)
  if (d < 60) return 'just now'
  if (d < 3600) return `${Math.floor(d / 60)} min ago`
  if (d < 86400) return `${Math.floor(d / 3600)} h ago`
  if (d < 86400 * 7) return `${Math.floor(d / 86400)} d ago`
  // D9 QA polish 5: relative everywhere (an old project member read "10/25/2026" next to "2 h ago").
  if (d < 86400 * 35) return `${Math.floor(d / (86400 * 7))} wk ago`
  if (d < 86400 * 365) return `${Math.max(1, Math.floor(d / (86400 * 30.44)))} mo ago`
  return `${Math.floor(d / (86400 * 365.25))} yr ago`
}
