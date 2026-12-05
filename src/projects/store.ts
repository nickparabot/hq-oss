/**
 * D9 HQ Projects, the app side: one store per backend that Home, the project screen, the Move
 * sheet and the Automations screen share (HQ v2 chats spec Part C, C.4 to C.7).
 *
 * What the phone keeps at rest (AC-P23, RC-C6), and nothing else from Part C, all in the
 * encrypted content cache (SR-19; wiped with the backend or on revoke, AC-65, because
 * `contentCache.wipe(backendId)` removes the whole backend directory):
 *   1. `projects.index`     the `GET projects` reply as parsed (names, emoji, colour, flags, rev).
 *      (Named so it never matches the gateway's own projects RPC name: the AC-63 contract scan
 *      reads every quoted literal, comments included.)
 *   2. (inside 1)           the member list (profile, member id, project id)
 *   3. `projects.chats.<id>` the last `GET …/chats` first page per project (offline state)
 *   4. `projects.pending`   membership retries for chats started in a project (C.5, AC-P17)
 * Nothing here is logged: errors carry the connector's code only, never a name or an id.
 *
 * Writes go to the connector first and the local copy follows the reply (no optimistic edits a
 * stale rev could contradict, C.4). A move is the exception the spec allows: it is last-write-wins
 * and idempotent, so the index updates as soon as the reply lands, and Undo sends the previous
 * project back.
 */
import { useSyncExternalStore } from 'react'

import { BackendHttpError } from '../backends/client'
import type { BackendRecord } from '../backends/store'
import { parseFolderList, type FolderList } from './folders'
import { errorLine, memberKey, parseProject, parseProjectChats, parseProjectList, PROJECT_ID, type Project, type ProjectChat, type ProjectColor, type ProjectList } from './model'

export interface ProjectsApi {
  projects(includeArchived?: boolean): Promise<unknown>
  createProject(body: { client_ref: string; name: string; emoji?: string; color?: string }): Promise<unknown>
  updateProject(id: string, body: { if_rev: number; name?: string; emoji?: string; color?: string; archived?: boolean; folder_path?: string | null }): Promise<unknown>
  /** D9b (C.7): `GET projects/folders`. */
  projectFolders(): Promise<unknown>
  deleteProject(id: string): Promise<unknown>
  setMembership(body: { kind: 'session'; profile: string; member_id: string; project_id: string | null }): Promise<unknown>
  projectChats(id: string, opts?: { limit?: number; before?: string | null; includeArchived?: boolean }): Promise<unknown>
}

export interface ProjectsCache {
  get<T>(backendId: string, name: string): Promise<T | null>
  set(backendId: string, name: string, value: unknown): Promise<void>
  remove(backendId: string, name: string): Promise<void>
}

export interface PendingMove {
  projectId: string
  profile: string
  memberId: string
  /** ms: when the chat was started (retries stop 24 h later, C.5). */
  firstAt: number
}

export interface ProjectsDeps {
  api: (record: BackendRecord) => ProjectsApi
  cache: ProjectsCache
  /** 16 to 64 url-safe characters (the connector's `client_ref`, RC-C3). */
  clientRef: () => string
  now?: () => number
}

export type ProjectsStatus = 'idle' | 'loading' | 'ready' | 'unsupported' | 'error'

export interface ProjectsState {
  status: ProjectsStatus
  list: ProjectList | null
  /** ms: when the shown list was loaded, while showing the cached copy (offline, AC-57). */
  staleAt: number | null
  error: string
  /** Archived projects, read on demand ("Archived projects" in All projects). */
  archived: Project[] | null
}

export const RETRY_FOR_MS = 24 * 3600 * 1000
const LIST = 'projects.index'
const PENDING = 'projects.pending'
const chatsName = (id: string) => `projects.chats.${id}`
const EMPTY: ProjectsState = { status: 'idle', list: null, staleAt: null, error: '', archived: null }

export class ProjectError extends Error {
  readonly code: string
  constructor(code: string, name = '') {
    super(errorLine(code, name))
    this.name = 'ProjectError'
    this.code = code
  }
}

function codeOf(e: unknown): string {
  return e instanceof BackendHttpError ? e.code || `http_${e.status}` : 'network'
}

/** A 404 with no code means the route isn't there (older connector, or the edge row isn't live). */
function unsupported(e: unknown): boolean {
  return e instanceof BackendHttpError && (e.status === 404 || e.status === 405) && e.code !== 'unknown_project'
}

export class ProjectsStore {
  private deps: ProjectsDeps | null = null
  private states = new Map<string, ProjectsState>()
  private listeners = new Set<() => void>()
  private loading = new Map<string, Promise<void>>()

  configure(deps: ProjectsDeps): void {
    this.deps = deps
  }

  private d(): ProjectsDeps {
    if (!this.deps) throw new Error('projects store not configured')
    return this.deps
  }

  private now(): number {
    return this.deps?.now?.() ?? Date.now()
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  get(backendId: string): ProjectsState {
    return this.states.get(backendId) ?? EMPTY
  }

  private put(backendId: string, patch: Partial<ProjectsState>): void {
    this.states.set(backendId, { ...this.get(backendId), ...patch })
    for (const fn of [...this.listeners]) fn()
  }

  /** Forget a backend's in-memory state (the cache itself goes with contentCache.wipe). */
  forget(backendId: string): void {
    this.states.delete(backendId)
    for (const fn of [...this.listeners]) fn()
  }

  // ------------------------------------------------------------------ list (AC-P12, AC-P20)

  /** Show the cached list first (stale until fresh), then `GET projects`; flush pending moves. */
  load(record: BackendRecord): Promise<void> {
    const running = this.loading.get(record.id)
    if (running) return running
    const p = this.doLoad(record).finally(() => this.loading.delete(record.id))
    this.loading.set(record.id, p)
    return p
  }

  private async doLoad(record: BackendRecord): Promise<void> {
    const { cache } = this.d()
    const cur = this.get(record.id)
    if (!cur.list) {
      const cached = await cache.get<{ list: unknown; at: number }>(record.id, LIST).catch(() => null)
      const list = cached ? parseProjectList(cached.list) : null
      if (list && !this.get(record.id).list) this.put(record.id, { list, staleAt: cached?.at ?? null })
    }
    if (this.get(record.id).status !== 'ready') this.put(record.id, { status: this.get(record.id).list ? 'ready' : 'loading' })
    try {
      await this.flushPending(record)
      const raw = await this.d().api(record).projects(false)
      const list = parseProjectList(raw)
      if (!list) throw new ProjectError('bad_reply')
      await this.saveList(record.id, raw, list)
    } catch (e) {
      if (unsupported(e)) {
        this.put(record.id, { status: 'unsupported', list: null, staleAt: null, error: '' })
        return
      }
      const has = !!this.get(record.id).list
      this.put(record.id, { status: has ? 'ready' : 'error', staleAt: has ? (this.get(record.id).staleAt ?? this.now()) : null, error: codeOf(e) })
    }
  }

  private async saveList(backendId: string, raw: unknown, list: ProjectList): Promise<void> {
    const at = this.now()
    this.put(backendId, { status: 'ready', list, staleAt: null, error: '' })
    await this.d().cache.set(backendId, LIST, { list: raw, at }).catch(() => undefined)
  }

  async loadArchived(record: BackendRecord): Promise<void> {
    try {
      const list = parseProjectList(await this.d().api(record).projects(true))
      this.put(record.id, { archived: list ? list.projects.filter((p) => p.archived) : [] })
    } catch {
      this.put(record.id, { archived: this.get(record.id).archived ?? [] })
    }
  }

  // ------------------------------------------------------------------ lifecycle (AC-P19)

  async create(record: BackendRecord, fields: { name: string; emoji?: string; color?: ProjectColor | '' }): Promise<Project> {
    const body = { client_ref: this.d().clientRef(), name: fields.name, ...(fields.emoji ? { emoji: fields.emoji } : {}), ...(fields.color ? { color: fields.color } : {}) }
    let raw: unknown
    try {
      raw = await this.d().api(record).createProject(body)
    } catch (e) {
      throw new ProjectError(codeOf(e), fields.name)
    }
    const p = parseProject(raw)
    if (!p) throw new ProjectError('bad_reply')
    await this.load(record)
    return p
  }

  async update(record: BackendRecord, project: Project, changes: { name?: string; emoji?: string; color?: ProjectColor | ''; archived?: boolean; folder_path?: string | null }): Promise<Project> {
    try {
      const p = parseProject(await this.d().api(record).updateProject(project.id, { if_rev: project.rev, ...changes }))
      if (!p) throw new ProjectError('bad_reply')
      await this.load(record)
      if (this.get(record.id).archived) await this.loadArchived(record)
      return p
    } catch (e) {
      const code = e instanceof ProjectError ? e.code : codeOf(e)
      // C.4 two phones: a stale edit reloads, then says so.
      if (code === 'stale_rev') await this.load(record)
      throw new ProjectError(code, changes.name ?? project.name)
    }
  }

  async remove(record: BackendRecord, project: Project): Promise<number> {
    let raw: unknown
    try {
      raw = await this.d().api(record).deleteProject(project.id)
    } catch (e) {
      throw new ProjectError(codeOf(e))
    }
    await this.d().cache.remove(record.id, chatsName(project.id)).catch(() => undefined)
    await this.load(record)
    if (this.get(record.id).archived) await this.loadArchived(record)
    const n = (raw as { members_removed?: unknown } | null)?.members_removed
    return typeof n === 'number' ? n : 0
  }

  // ------------------------------------------------------------------ linked folders (D9b)

  /** The picker's list, straight from the connector (never cached: the roots can change). */
  async folders(record: BackendRecord): Promise<FolderList> {
    let raw: unknown
    try {
      raw = await this.d().api(record).projectFolders()
    } catch (e) {
      throw new ProjectError(codeOf(e))
    }
    const list = parseFolderList(raw)
    if (!list) throw new ProjectError('bad_reply')
    return list
  }

  /**
   * HQ-RS-9: a FRESH `GET projects` for New chat in a project. Never answers from the cache: a
   * failure throws (the screen then offers Retry or "Start without folder"). The reply also
   * refreshes the shared list. `null` when the project is gone.
   */
  async fresh(record: BackendRecord, projectId: string): Promise<Project | null> {
    let raw: unknown
    try {
      raw = await this.d().api(record).projects(false)
    } catch (e) {
      throw new ProjectError(codeOf(e))
    }
    const list = parseProjectList(raw)
    if (!list) throw new ProjectError('bad_reply')
    await this.saveList(record.id, raw, list)
    return list.projects.find((p) => p.id === projectId) ?? null
  }

  // ------------------------------------------------------------------ membership (AC-P15)

  /** Move a chat (by its lineage key) into `projectId`, or out of every project with null. */
  async move(record: BackendRecord, row: { profile: string; id: string; rootId?: string }, projectId: string | null): Promise<{ previous: string | null }> {
    let raw: unknown
    try {
      raw = await this.d().api(record).setMembership({ kind: 'session', profile: row.profile, member_id: row.rootId || row.id, project_id: projectId })
    } catch (e) {
      throw new ProjectError(codeOf(e))
    }
    const r = (raw ?? {}) as { member?: { member_id?: unknown } | null; previous_project_id?: unknown }
    const previous = typeof r.previous_project_id === 'string' && PROJECT_ID.test(r.previous_project_id) ? r.previous_project_id : null
    const stored = r.member && typeof r.member.member_id === 'string' ? r.member.member_id : row.rootId || row.id
    this.patchMember(record.id, row.profile, stored, projectId)
    void this.load(record)
    return { previous }
  }

  private patchMember(backendId: string, profile: string, memberId: string, projectId: string | null): void {
    const cur = this.get(backendId).list
    if (!cur) return
    const key = memberKey(profile, memberId)
    const members = cur.members.filter((m) => memberKey(m.profile, m.memberId) !== key)
    if (projectId) members.push({ profile, memberId, projectId })
    this.put(backendId, { list: { ...cur, members } })
  }

  // ------------------------------------------------------------------ new chat in a project (AC-P17)

  /**
   * File a chat this phone just started inside a project. Called with `session.create`'s
   * `stored_session_id` before the first prompt goes out. The retry is persisted first, so a
   * dropped network between the two calls still files the chat later (24 h, idempotent).
   * Never throws: the chat opens whatever happens here.
   */
  async fileNewChat(record: BackendRecord, projectId: string, profile: string, storedId: string): Promise<boolean> {
    if (!PROJECT_ID.test(projectId)) return false
    const pending: PendingMove = { projectId, profile, memberId: storedId, firstAt: this.now() }
    const list = await this.pending(record.id)
    await this.savePending(record.id, [...list.filter((p) => !(p.profile === profile && p.memberId === storedId)), pending])
    return this.tryPending(record, pending)
  }

  async pending(backendId: string): Promise<PendingMove[]> {
    const raw = await this.d().cache.get<PendingMove[]>(backendId, PENDING).catch(() => null)
    return Array.isArray(raw) ? raw.filter((p) => p && PROJECT_ID.test(p.projectId) && typeof p.profile === 'string' && typeof p.memberId === 'string') : []
  }

  private async savePending(backendId: string, list: PendingMove[]): Promise<void> {
    if (list.length) await this.d().cache.set(backendId, PENDING, list)
    else await this.d().cache.remove(backendId, PENDING).catch(() => undefined)
  }

  private async dropPending(backendId: string, done: PendingMove): Promise<void> {
    const list = await this.pending(backendId)
    await this.savePending(backendId, list.filter((p) => !(p.profile === done.profile && p.memberId === done.memberId)))
  }

  /** One attempt. Success, or a refusal that will never succeed (404/422), clears it. */
  private async tryPending(record: BackendRecord, p: PendingMove): Promise<boolean> {
    try {
      await this.d().api(record).setMembership({ kind: 'session', profile: p.profile, member_id: p.memberId, project_id: p.projectId })
      await this.dropPending(record.id, p)
      this.patchMember(record.id, p.profile, p.memberId, p.projectId)
      return true
    } catch (e) {
      if (e instanceof BackendHttpError && (e.status === 404 || e.status === 422 || e.status === 403)) await this.dropPending(record.id, p)
      return false
    }
  }

  /** Retry every pending move younger than 24 h; older ones are dropped (C.5). */
  async flushPending(record: BackendRecord): Promise<void> {
    const now = this.now()
    const list = await this.pending(record.id)
    const live = list.filter((p) => now - p.firstAt < RETRY_FOR_MS)
    if (live.length !== list.length) await this.savePending(record.id, live)
    for (const p of live) await this.tryPending(record, p)
  }

  // ------------------------------------------------------------------ project screen rows (AC-P16)

  async chats(record: BackendRecord, projectId: string, before: string | null = null): Promise<{ chats: ProjectChat[]; next: string | null }> {
    const raw = await this.d().api(record).projectChats(projectId, { limit: 50, before })
    const page = parseProjectChats(raw)
    if (!page) throw new ProjectError('bad_reply')
    if (!before) await this.d().cache.set(record.id, chatsName(projectId), { page: raw, at: this.now() }).catch(() => undefined)
    return page
  }

  async cachedChats(backendId: string, projectId: string): Promise<{ chats: ProjectChat[]; at: number } | null> {
    const c = await this.d().cache.get<{ page: unknown; at: number }>(backendId, chatsName(projectId)).catch(() => null)
    const page = c ? parseProjectChats(c.page) : null
    return page && c ? { chats: page.chats, at: c.at } : null
  }
}

export const projectsStore = new ProjectsStore()

export function useProjectsState(backendId: string): ProjectsState {
  return useSyncExternalStore(projectsStore.subscribe, () => projectsStore.get(backendId))
}
