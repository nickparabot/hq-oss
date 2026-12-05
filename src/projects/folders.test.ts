/**
 * @jest-environment node
 *
 * D9b linked folders, the pure side and the session seam (HQ v2 chats spec C.5; HQ-RS-9, RC-C4,
 * RC-C6, AC-P18).
 *
 *  - parsing: a folder path survives only when the connector says allowed and not missing;
 *  - the request builder (`sessionCreateParams`) takes `cwd` only from a project object, and omits
 *    it when `allowed` is false, `missing` is true or `path` is empty;
 *  - a ChatSession started in a project sends exactly that `session.create`, and the local
 *    "Started without the <label> folder…" notice never appears in any request.
 */
import { ChatSession, type ChatTransport } from '../chat/session'
import type { ChatEvent } from '../chat/transcript'
import { cwdFor, folderMeta, folderNotice, parseFolderList, planStart, putProjectStart, sessionCreateParams, takeProjectStart } from './folders'
import { parseFolder, parseProject, type Project, type ProjectFolder } from './model'

const A = 'prj_AAAAAAAAAAAAAAAAAAAAAA'
const HQ = '/home/user/work/hq'
const ok: ProjectFolder = { path: HQ, label: 'hq', missing: false, allowed: true }
const proj = (folder: ProjectFolder | null): Pick<Project, 'id' | 'folder'> => ({ id: A, folder })

describe('parseFolder / parseProject (RC-C4 on the phone)', () => {
  it('keeps the path only when allowed and not missing', () => {
    expect(parseFolder({ path: HQ, label: 'hq', missing: false, allowed: true })).toEqual(ok)
    expect(parseFolder({ path: HQ, label: 'hq', missing: false, allowed: false })).toEqual({ path: '', label: 'hq', missing: false, allowed: false })
    // A buggy server sending a path with allowed:false, or missing:true, still gives no path.
    expect(parseFolder({ path: HQ, label: 'hq', missing: true, allowed: true })).toEqual({ path: '', label: 'hq', missing: true, allowed: false })
    expect(parseFolder({ path: 'relative/x', label: 'x', missing: false, allowed: true })).toEqual({ path: '', label: 'x', missing: false, allowed: false })
    expect(parseFolder({ path: '/a\u0000b', label: 'x', missing: false, allowed: true })?.path).toBe('')
    expect(parseFolder({ path: '/' + 'a'.repeat(1100), label: 'x', missing: false, allowed: true })?.path).toBe('')
    expect(parseFolder(null)).toBeNull()
    expect(parseFolder('x')).toBeNull()
  })

  it('a project reply carries the folder (null when none)', () => {
    const base = { id: A, name: 'HQ', emoji: '', color: '', archived: false, rev: 1, created_at: 1, updated_at: 1, member_count: 0 }
    expect(parseProject({ ...base, folder: null })?.folder).toBeNull()
    expect(parseProject(base)?.folder).toBeNull()
    expect(parseProject({ ...base, folder: { path: HQ, label: 'hq', missing: false, allowed: true } })?.folder).toEqual(ok)
  })

  it('parseFolderList: absolute, de-duplicated paths only; control characters cleaned', () => {
    const list = parseFolderList({
      roots: ['work', '\u202eevil', 3],
      folders: [
        { path: HQ, label: 'hq', last_commit_at: 10 },
        { path: HQ, label: 'again', last_commit_at: 1 },
        { path: 'rel', label: 'rel' },
        { path: '/x/zim', label: 'z\u200bim' },
        'junk'
      ]
    })
    expect(list).toEqual({ roots: ['work', 'evil'], folders: [{ path: HQ, label: 'hq', lastCommitAt: 10 }, { path: '/x/zim', label: 'zim', lastCommitAt: 0 }] })
    expect(parseFolderList({ roots: [] })).toBeNull()
    expect(parseFolderList({ roots: [], folders: [] })).toEqual({ roots: [], folders: [] })
  })
})

describe('the request builder (HQ-RS-9)', () => {
  it('cwd comes from the project object only', () => {
    expect(sessionCreateParams('linus', proj(ok))).toEqual({ profile: 'linus', source: 'hq', cwd: HQ })
    expect(cwdFor(proj(ok))).toBe(HQ)
  })

  it.each([
    ['allowed false', { ...ok, allowed: false }],
    ['missing true', { ...ok, missing: true }],
    ['path empty', { ...ok, path: '' }],
    ['path relative', { ...ok, path: 'work/hq' }]
  ])('omits cwd when %s', (_name, folder) => {
    expect(sessionCreateParams('linus', proj(folder))).toEqual({ profile: 'linus', source: 'hq' })
    expect(cwdFor(proj(folder))).toBeUndefined()
  })

  it('omits cwd with no project, a project with no folder, and keeps the D9 shape', () => {
    expect(sessionCreateParams('linus')).toEqual({ profile: 'linus', source: 'hq' })
    expect(sessionCreateParams('linus', null)).toEqual({ profile: 'linus', source: 'hq' })
    expect(sessionCreateParams('linus', proj(null))).toEqual({ profile: 'linus', source: 'hq' })
    expect(sessionCreateParams('', proj(null))).toEqual({ source: 'hq' })
  })

  it('takes no other input: the builder has exactly two parameters', () => {
    expect(sessionCreateParams.length).toBe(2)
  })
})

describe('notices and header meta (AC-P18, C.5)', () => {
  it('says why a folder was not used, on which backend', () => {
    expect(folderNotice(proj({ ...ok, path: '', missing: true, allowed: false }), 'agentbox')).toBe('Started without the hq folder (not found on agentbox)')
    expect(folderNotice(proj({ ...ok, path: '', allowed: false }), 'agentbox')).toBe('Started without the hq folder (no longer allowed on agentbox)')
    expect(folderNotice(proj(ok), 'agentbox')).toBeNull()
    expect(folderNotice(proj(null), 'agentbox')).toBeNull()
  })

  it('header meta: label, or the problem', () => {
    expect(folderMeta(proj(ok))).toEqual({ text: 'hq', ok: true })
    expect(folderMeta(proj({ ...ok, path: '', allowed: false }))).toEqual({ text: 'Linked folder no longer allowed', ok: false })
    expect(folderMeta(proj({ ...ok, path: '', missing: true, allowed: false }))).toEqual({ text: 'Linked folder not found', ok: false })
    expect(folderMeta(proj(null))).toBeNull()
  })

  it('a start plan is taken once', () => {
    putProjectStart('be', 'linus', A, planStart(proj(ok), 'agentbox'))
    expect(takeProjectStart('be', 'linus', A)).toEqual({ project: proj(ok), folderLabel: 'hq', notice: null })
    expect(takeProjectStart('be', 'linus', A)).toBeNull()
  })
})

// ---- the session seam ----------------------------------------------------------------------------

type Handler = (params: Record<string, unknown>) => unknown

function transport(info: Record<string, unknown> = {}) {
  const any = new Set<(e: ChatEvent) => void>()
  const calls: [string, Record<string, unknown>][] = []
  const all: Record<string, Handler> = {
    'session.create': (p) => ({ session_id: 'live-1', stored_session_id: 's-1', info: { model: 'm', ...(typeof p.cwd === 'string' ? { cwd: p.cwd } : { cwd: '/home/user/.hermes' }), ...info } }),
    'prompt.submit': () => ({ status: 'ok' })
  }
  const t: ChatTransport & { calls: typeof calls } = {
    calls,
    async request<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
      calls.push([method, params])
      const h = all[method]
      if (!h) throw new Error(`unexpected ${method}`)
      return (await h(params)) as T
    },
    onAny(h) {
      any.add(h)
      return () => any.delete(h)
    },
    onReady: () => () => undefined
  }
  return t
}

describe('ChatSession in a project (AC-P18, RC-C6)', () => {
  it('sends cwd from the fresh project record; shows the label; nothing else changes', async () => {
    const t = transport()
    const s = new ChatSession(t, { profile: 'linus', storedId: null, startIn: planStart(proj(ok), 'agentbox') })
    expect(s.current.folderLabel).toBe('hq')
    expect(await s.send('hello')).toBe(true)
    expect(t.calls[0]).toEqual(['session.create', { profile: 'linus', source: 'hq', cwd: HQ }])
    expect(t.calls[1][0]).toBe('prompt.submit')
    expect(s.current.folderLabel).toBe('hq')
    expect(s.current.folderNotice).toBeNull()
  })

  it.each([
    ['no longer allowed', { ...ok, path: '', allowed: false }, 'Started without the hq folder (no longer allowed on agentbox)'],
    ['not found', { ...ok, path: '', missing: true, allowed: false }, 'Started without the hq folder (not found on agentbox)']
  ])('%s: no cwd, the local notice shows and never reaches any request', async (_n, folder, notice) => {
    const t = transport()
    const s = new ChatSession(t, { profile: 'linus', storedId: null, startIn: planStart(proj(folder), 'agentbox') })
    expect(s.current.folderNotice).toBe(notice)
    expect(s.current.folderLabel).toBe('')
    await s.send('hello')
    await s.send('again')
    expect(t.calls[0]).toEqual(['session.create', { profile: 'linus', source: 'hq' }])
    const wire = JSON.stringify(t.calls)
    expect(wire).not.toContain('Started without')
    expect(wire).not.toContain('folder (')
    expect(wire).not.toContain(HQ)
    expect(s.current.transcript.items.map((i) => JSON.stringify(i)).join()).not.toContain('Started without')
  })

  it('the gateway did not keep the folder (isdir failed): the label goes, a local notice says so', async () => {
    const t = transport({ cwd: '/home/user/.hermes' })
    const s = new ChatSession(t, { profile: 'linus', storedId: null, startIn: planStart(proj(ok), 'agentbox') })
    await s.send('hello')
    expect(t.calls[0][1]).toMatchObject({ cwd: HQ })
    expect(s.current.folderLabel).toBe('')
    expect(s.current.folderNotice).toBe('Started without the hq folder (not found on this backend)')
    expect(JSON.stringify(t.calls)).not.toContain('Started without')
  })

  it('a resumed chat (stored id) never sends a cwd, even with a plan', async () => {
    const t = transport()
    const s = new ChatSession(t, { profile: 'linus', storedId: 's-9', startIn: planStart(proj(ok), 'agentbox') })
    expect(s.current.folderLabel).toBeUndefined()
    expect(JSON.stringify(t.calls)).not.toContain(HQ)
  })

  it('a Home chat (no plan) is the D9 shape', async () => {
    const t = transport()
    const s = new ChatSession(t, { profile: 'linus', storedId: null })
    await s.send('hi')
    expect(t.calls[0]).toEqual(['session.create', { profile: 'linus', source: 'hq' }])
  })
})
