/**
 * D9b linked folders, the pure side (HQ v2 chats spec Part C, C.5; HQ-RS-9, RC-C4, AC-P18).
 *
 * The phone never types a path. A folder is linked only by picking from `GET projects/folders`
 * (the operator's roots, HQ-RS-8), and a chat starts in it only when:
 *   - the project record came from a `GET projects` made when the user tapped New chat (never the
 *     cached list; the screen calls `projectsStore.fresh`), and
 *   - that record says `folder.allowed && !folder.missing` with a non-empty `path`.
 * `sessionCreateParams` is the ONE place `session.create` params are built for a new HQ chat, and
 * it takes `cwd` only from such a project object (HQ-RS-9; unit-tested in folders.test.ts).
 *
 * The "Started without the <label> folder…" notice is local: the chat screen renders it and
 * nothing here puts it in a request (RC-C6).
 */
import type { Project } from './model'

export interface FolderChoice {
  path: string
  label: string
  lastCommitAt: number
}

export interface FolderList {
  /** Root labels (folder names), in the operator's order. Empty = no folder can be linked (A-2). */
  roots: string[]
  folders: FolderChoice[]
}

function obj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g
const clean = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(CONTROL, '').trim().slice(0, max) : '')

/** `GET projects/folders` → what the picker may offer (nothing else is ever offered). */
export function parseFolderList(raw: unknown): FolderList | null {
  const r = obj(raw)
  if (!r || !Array.isArray(r.roots) || !Array.isArray(r.folders)) return null
  const roots = r.roots.slice(0, 32).map((x) => clean(x, 80)).filter(Boolean)
  const seen = new Set<string>()
  const folders: FolderChoice[] = []
  for (const item of r.folders.slice(0, 200)) {
    const o = obj(item)
    if (!o || typeof o.path !== 'string') continue
    const path = o.path
    if (path.length > 1024 || !path.startsWith('/') || path.includes('\u0000') || seen.has(path)) continue
    seen.add(path)
    const label = clean(o.label, 80) || path.split('/').filter(Boolean).pop() || path
    const at = typeof o.last_commit_at === 'number' && Number.isFinite(o.last_commit_at) ? o.last_commit_at : 0
    folders.push({ path, label, lastCommitAt: at })
  }
  return { roots, folders }
}

/** HQ-RS-9: the cwd a new chat in `project` may start in, or undefined. Only from a project object. */
export function cwdFor(project: Pick<Project, 'folder'> | null | undefined): string | undefined {
  const f = project?.folder
  if (!f || !f.allowed || f.missing || !f.path || !f.path.startsWith('/')) return undefined
  return f.path
}

/**
 * The params of `session.create` for a chat this phone starts. `project` is the FRESH project
 * record when the chat is started inside a project, otherwise nothing; there is no other input a
 * cwd can come from.
 */
export function sessionCreateParams(profile: string, project?: Pick<Project, 'folder'> | null): Record<string, unknown> {
  const cwd = cwdFor(project)
  return { ...(profile ? { profile } : {}), source: 'hq', ...(cwd ? { cwd } : {}) }
}

/** AC-P18: the local one-line notice when a project's folder can't be used, else null. */
export function folderNotice(project: Pick<Project, 'folder'> | null | undefined, backendLabel: string): string | null {
  const f = project?.folder
  if (!f || cwdFor(project)) return null
  return `Started without the ${f.label} folder (${f.missing ? 'not found' : 'no longer allowed'} on ${backendLabel})`
}

/** C.5 project header meta: the folder label, or what is wrong with it. */
export function folderMeta(project: Pick<Project, 'folder'> | null | undefined): { text: string; ok: boolean } | null {
  const f = project?.folder
  if (!f) return null
  if (f.missing) return { text: 'Linked folder not found', ok: false }
  if (!f.allowed) return { text: 'Linked folder no longer allowed', ok: false }
  return { text: f.label, ok: true }
}

/**
 * What the chat screen needs to start a chat in a project: the fresh project record (the only cwd
 * source), the folder label for the header, and the local notice. Kept in memory only, keyed by
 * backend, profile and project, and taken once by the chat screen (never put in route params).
 */
export interface ProjectStart {
  project: Pick<Project, 'id' | 'folder'> | null
  folderLabel: string
  notice: string | null
}

export function planStart(project: Pick<Project, 'id' | 'folder'> | null, backendLabel: string): ProjectStart {
  const cwd = cwdFor(project)
  return { project, folderLabel: cwd ? (project?.folder?.label ?? '') : '', notice: folderNotice(project, backendLabel) }
}

const starts = new Map<string, ProjectStart>()
const startKey = (backendId: string, profile: string, projectId: string) => `${backendId}\u0000${profile}\u0000${projectId}`

export function putProjectStart(backendId: string, profile: string, projectId: string, start: ProjectStart): void {
  starts.set(startKey(backendId, profile, projectId), start)
}

/** Taken once: a second New chat must check the folder again. */
export function takeProjectStart(backendId: string, profile: string, projectId: string): ProjectStart | null {
  const k = startKey(backendId, profile, projectId)
  const s = starts.get(k) ?? null
  starts.delete(k)
  return s
}
