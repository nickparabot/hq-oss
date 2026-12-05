/**
 * D9 HQ Projects, the pure side (HQ v2 chats spec Part C, C.3 to C.6). Parsing the connector's
 * replies, the membership index, the strip order, the tag and chip text, and search. No React,
 * no storage, no network: unit-tested in model.test.ts.
 *
 * A project is the connector's object (owner-scoped, HQ-RS-7). Membership is keyed by
 * `(profile, lineage root id)`, so a row matches on `rootId ?? id` (C.4, AC-P22).
 *
 * Needs you never imports this module (C-3, AC-P14): projects only decide where a chat row is
 * also shown, never whether something waiting on Kuda is shown.
 */
import type { SessionSummary } from '../chat/api'

export const PROJECT_ID = /^prj_[A-Za-z0-9_-]{22}$/
export const PROJECT_COLORS = ['slate', 'blue', 'teal', 'green', 'amber', 'orange', 'rose', 'violet'] as const
export type ProjectColor = (typeof PROJECT_COLORS)[number]
export const NAME_MAX = 40
/** AC-P13: the tag shows the name cut to 16 characters. */
export const TAG_MAX = 16
/** C.6 header: up to 3 faces, then "+n". */
export const MAX_FACES = 3

/**
 * D9b (RC-C4): the stored folder as the connector re-checked it on THIS read. `path` is '' unless
 * `allowed`; the phone uses it only through `cwdFor` (folders.ts), from a fresh `GET projects`.
 */
export interface ProjectFolder {
  path: string
  label: string
  missing: boolean
  allowed: boolean
}

export interface Project {
  id: string
  name: string
  emoji: string
  color: ProjectColor | ''
  /** D9b linked folder, or null when none is linked. */
  folder: ProjectFolder | null
  archived: boolean
  rev: number
  createdAt: number
  updatedAt: number
  memberCount: number
}

export interface Member {
  profile: string
  memberId: string
  projectId: string
}

export interface ProjectList {
  projects: Project[]
  members: Member[]
  limits: { active: number; total: number; members: number }
}

/** A row of `GET projects/{id}/chats`: the SessionListRow shape plus profile, last_active, archived. */
export interface ProjectChat extends SessionSummary {
  profile: string
  rootId: string
  archived: boolean
}

function obj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}
function str(v: unknown, max = 200): string {
  return typeof v === 'string' ? v.slice(0, max) : ''
}
function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

// Control and format characters never reach the screen (C.3 names; the server cleans them too).
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g
const PROFILE = /^[A-Za-z0-9_-]{1,64}$/
const SESSION = /^[A-Za-z0-9_-]{1,128}$/

/** The cleaning the connector applies (C.3), so the phone can say \"already exists\" early. */
export function cleanName(raw: string): string {
  return raw.replace(/[\n\r\t]/g, ' ').replace(CONTROL, '').replace(/\s+/g, ' ').trim()
}

export function nameKey(name: string): string {
  return cleanName(name).toLocaleLowerCase()
}

const FOLDER_PATH_MAX = 1024

/** RC-C4 on the phone too: a path is kept only when the connector says allowed and not missing. */
export function parseFolder(raw: unknown): ProjectFolder | null {
  const f = obj(raw)
  if (!f) return null
  const label = cleanName(str(f.label, 200)).slice(0, 80)
  const missing = f.missing === true
  const allowed = f.allowed === true && !missing
  const path = str(f.path, FOLDER_PATH_MAX + 1)
  const okPath = allowed && path.length <= FOLDER_PATH_MAX && path.startsWith('/') && !path.includes('\u0000') ? path : ''
  if (!label && !okPath) return null
  return { path: okPath, label: label || okPath.split('/').filter(Boolean).pop() || 'folder', missing, allowed: allowed && !!okPath }
}

export function parseProject(raw: unknown): Project | null {
  const r = obj(raw)
  if (!r || typeof r.id !== 'string' || !PROJECT_ID.test(r.id)) return null
  const name = cleanName(str(r.name, 200)).slice(0, NAME_MAX)
  if (!name) return null
  const color = PROJECT_COLORS.includes(r.color as ProjectColor) ? (r.color as ProjectColor) : ''
  const emoji = typeof r.emoji === 'string' && r.emoji.length <= 16 ? r.emoji.replace(CONTROL, (c) => (c === '\u200d' ? c : '')) : ''
  return {
    id: r.id,
    name,
    emoji,
    color,
    folder: parseFolder(r.folder),
    archived: r.archived === true,
    rev: Number.isInteger(r.rev) && (r.rev as number) > 0 ? (r.rev as number) : 1,
    createdAt: num(r.created_at),
    updatedAt: num(r.updated_at),
    memberCount: Number.isInteger(r.member_count) && (r.member_count as number) >= 0 ? (r.member_count as number) : 0
  }
}

export function parseProjectList(raw: unknown): ProjectList | null {
  const r = obj(raw)
  if (!r || !Array.isArray(r.projects)) return null
  const seen = new Set<string>()
  const projects: Project[] = []
  for (const item of r.projects.slice(0, 200)) {
    const p = parseProject(item)
    if (!p || seen.has(p.id)) continue
    seen.add(p.id)
    projects.push(p)
  }
  const members: Member[] = []
  for (const m of Array.isArray(r.members) ? r.members.slice(0, 5000) : []) {
    const o = obj(m)
    if (!o || o.kind !== 'session') continue
    const profile = str(o.profile, 64)
    const memberId = str(o.member_id, 128)
    const projectId = str(o.project_id, 40)
    if (PROFILE.test(profile) && SESSION.test(memberId) && seen.has(projectId)) members.push({ profile, memberId, projectId })
  }
  const l = obj(r.limits)
  return { projects, members, limits: { active: num(l?.active) || 30, total: num(l?.total) || 100, members: num(l?.members) || 2000 } }
}

export function parseProjectChats(raw: unknown): { chats: ProjectChat[]; next: string | null } | null {
  const r = obj(raw)
  if (!r || !Array.isArray(r.chats)) return null
  const chats: ProjectChat[] = []
  for (const item of r.chats.slice(0, 200)) {
    const o = obj(item)
    if (!o) continue
    const id = str(o.id, 128)
    const profile = str(o.profile, 64)
    if (!SESSION.test(id) || !PROFILE.test(profile)) continue
    const startedAt = num(o.started_at)
    const row: ProjectChat = {
      id,
      profile,
      rootId: SESSION.test(str(o._lineage_root_id, 128)) ? str(o._lineage_root_id, 128) : id,
      title: str(o.title, 300),
      preview: str(o.preview, 300),
      startedAt,
      lastActive: num(o.last_active) || startedAt,
      messageCount: num(o.message_count),
      archived: o.archived === true
    }
    if ('source' in o) row.source = str(o.source, 64)
    chats.push(row)
  }
  const next = typeof r.next === 'string' && r.next.length <= 256 ? r.next : null
  return { chats, next }
}

// ---------------------------------------------------------------- membership (C.4, AC-P22)

export function memberKey(profile: string, id: string): string {
  return `${profile}\u0000${id}`
}

/** The key a chat row is filed under: the lineage root when the row has one, otherwise its id. */
export function rowKey(row: { profile: string; id: string; rootId?: string }): string {
  return memberKey(row.profile, row.rootId || row.id)
}

/** Row key -> its ACTIVE project. Archived projects show no tag (C.4 Archive, AC-P13). */
export function memberIndex(list: ProjectList | null): Map<string, Project> {
  const out = new Map<string, Project>()
  if (!list) return out
  const active = new Map(list.projects.filter((p) => !p.archived).map((p) => [p.id, p]))
  for (const m of list.members) {
    const p = active.get(m.projectId)
    if (p) out.set(memberKey(m.profile, m.memberId), p)
  }
  return out
}

/** Row key -> project id, archived projects included (the Move sheet's tick, Undo). */
export function currentProjectOf(list: ProjectList | null, row: { profile: string; id: string; rootId?: string }): string | null {
  if (!list) return null
  const key = rowKey(row)
  return list.members.find((m) => memberKey(m.profile, m.memberId) === key)?.projectId ?? null
}

// ---------------------------------------------------------------- display (C.3, C.6)

/** The leading mark: the emoji when set, otherwise the name's first letter on the colour. */
export function markOf(p: Pick<Project, 'emoji' | 'name' | 'color'>): { kind: 'emoji'; text: string } | { kind: 'letter'; text: string; color: ProjectColor } {
  if (p.emoji) return { kind: 'emoji', text: p.emoji }
  const first = Array.from(p.name.trim())[0] ?? '?'
  return { kind: 'letter', text: first.toLocaleUpperCase(), color: p.color || 'slate' }
}

/** AC-P13: the name cut to 16 characters (code points, so an emoji is never split). */
export function tagName(name: string): string {
  const chars = Array.from(name)
  return chars.length > TAG_MAX ? `${chars.slice(0, TAG_MAX - 1).join('')}…` : name
}

/** AC-P23: "<name> project, <n> chats[, <m> waiting on you]". */
export function chipA11y(name: string, chats: number, waiting: number): string {
  const base = `${name} project, ${chats} ${chats === 1 ? 'chat' : 'chats'}`
  return waiting > 0 ? `${base}, ${waiting} waiting on you` : base
}

export interface StripChip {
  project: Project
  /** Member chats this view counts (the agent filter narrows it, C.6). */
  chats: number
  waiting: number
  latest: number
  /** The agent filter is on and this project has none of that agent's chats: dimmed, still tappable. */
  dimmed: boolean
}

/**
 * C.6 item 3, AC-P12: one chip per active project. Projects with something waiting first, then the
 * latest member activity, then name. `rows` are the loaded session rows (all agents); `status` is
 * live state by stored id; `filter` is the agent filter ('' = all).
 */
export function stripChips(list: ProjectList | null, rows: readonly { profile: string; id: string; rootId?: string; lastActive: number }[], status: ReadonlyMap<string, string>, filter: string): StripChip[] {
  if (!list) return []
  const byKey = new Map(rows.map((r) => [rowKey(r), r]))
  const chips: StripChip[] = []
  for (const p of list.projects) {
    if (p.archived) continue
    const mine = list.members.filter((m) => m.projectId === p.id && (!filter || m.profile === filter))
    let waiting = 0
    let latest = 0
    for (const m of mine) {
      const r = byKey.get(memberKey(m.profile, m.memberId))
      if (!r) continue
      if (status.get(r.id) === 'waiting') waiting += 1
      latest = Math.max(latest, r.lastActive)
    }
    chips.push({ project: p, chats: filter ? mine.length : p.memberCount, waiting, latest, dimmed: !!filter && mine.length === 0 })
  }
  return chips.sort((a, b) => Number(b.waiting > 0) - Number(a.waiting > 0) || b.latest - a.latest || a.project.name.localeCompare(b.project.name))
}

/** AC-P21: project names that match the search, for the "Projects" group above the chat groups. */
export function searchProjects(list: ProjectList | null, query: string): Project[] {
  const q = query.trim().toLocaleLowerCase()
  if (!q || !list) return []
  return list.projects.filter((p) => !p.archived && p.name.toLocaleLowerCase().includes(q))
}

/** Up to 3 distinct agents of the project's chats (header faces), then how many more. */
export function facesOf(chats: readonly { profile: string }[]): { faces: string[]; more: number } {
  const unique = [...new Set(chats.map((c) => c.profile))]
  return { faces: unique.slice(0, MAX_FACES), more: Math.max(0, unique.length - MAX_FACES) }
}

/** The connector's refusal codes in Kuda's words (C.3, C.4). Unknown codes get a generic line. */
export function errorLine(code: string, name = ''): string {
  switch (code) {
    case 'name_taken':
      return `A project called ${name || 'that'} already exists`
    case 'limit_projects':
      return 'Archive a project first'
    case 'limit_members':
      return 'This backend holds 2,000 filed chats at most. Remove some from a project first.'
    case 'stale_rev':
      return 'Changed on another device. Check and try again.'
    case 'bad_name':
      return 'Use 1 to 40 characters'
    case 'bad_emoji':
      return 'Use one emoji, or none'
    case 'not_movable':
      return "This chat can't go in a project"
    case 'unknown_project':
      return 'That project is gone. Pull to refresh.'
    case 'rate_limited':
      return 'Too many changes. Try again in a few minutes.'
    case 'device_scope':
      return "This phone can't change projects"
    case 'folder_not_allowed':
      return "That folder can't be linked. Pick one from the list."
    default:
      return "Couldn't save. Try again."
  }
}
