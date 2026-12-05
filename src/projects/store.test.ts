/**
 * @jest-environment node
 *
 * D9 HQ Projects store (spec C.4, C.5, C.7): cached list then fresh (AC-P20 sync, AC-P16 stale),
 * unsupported routes hide Projects, moves with Undo (AC-P15), new chat filed with a persisted
 * 24 h retry (AC-P17), stale edits reload (AC-P19), and exactly what is kept at rest (AC-P23).
 */
import { randomBytes } from 'node:crypto'

import { BackendHttpError } from '../backends/client'
import type { BackendRecord } from '../backends/store'
import { ContentCache, MemoryBlobs } from '../storage/vault'
import { ProjectError, ProjectsStore, RETRY_FOR_MS, type ProjectsApi, type ProjectsCache } from './store'

const A = 'prj_AAAAAAAAAAAAAAAAAAAAAA'
const B = 'prj_BBBBBBBBBBBBBBBBBBBBBB'
const record = {
  id: 'be1',
  origin: 'https://hq.test',
  deviceId: 'd_1',
  label: 'S26',
  name: 'S26',
  profile: '',
  status: 'active',
  pairedAt: 1,
  fingerprint: 'x',
  securityLevel: 'tee',
  approvalKey: false
} as BackendRecord

const proj = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  emoji: '',
  color: '',
  archived: false,
  rev: 1,
  created_at: 1,
  updated_at: 1,
  member_count: 0,
  ...extra
})

function memCache() {
  const files = new Map<string, unknown>()
  const cache: ProjectsCache & { files: Map<string, unknown> } = {
    files,
    get: async <T>(b: string, n: string) => (files.has(`${b}/${n}`) ? (JSON.parse(JSON.stringify(files.get(`${b}/${n}`))) as T) : null),
    set: async (b, n, v) => void files.set(`${b}/${n}`, JSON.parse(JSON.stringify(v))),
    remove: async (b, n) => void files.delete(`${b}/${n}`)
  }
  return cache
}

function server() {
  const state = {
    projects: [proj(A, 'HQ'), proj(B, 'Zim')],
    members: [] as {
      kind: string
      profile: string
      member_id: string
      project_id: string
    }[],
    down: false
  }
  const calls: string[] = []
  const net = () => {
    if (state.down) throw new TypeError('Network request failed')
  }
  const api: ProjectsApi & { calls: string[] } = {
    calls,
    projects: jest.fn(async (arch?: boolean) => {
      calls.push(`GET projects${arch ? '?archived' : ''}`)
      net()
      return {
        projects: state.projects.filter((p) => arch || !p.archived),
        members: state.members,
        limits: { active: 30, total: 100, members: 2000 }
      }
    }),
    createProject: jest.fn(async (body) => {
      calls.push('POST projects')
      net()
      const p = proj('prj_NNNNNNNNNNNNNNNNNNNNNN', body.name)
      state.projects.push(p)
      return p
    }),
    updateProject: jest.fn(async (id, body) => {
      calls.push(`PATCH ${id}`)
      net()
      const p = state.projects.find((x) => x.id === id)
      if (!p) throw new BackendHttpError(404, 'unknown_project')
      if (body.if_rev !== p.rev) throw new BackendHttpError(409, 'stale_rev')
      Object.assign(p, {
        ...(body.name ? { name: body.name } : {}),
        ...(body.archived !== undefined ? { archived: body.archived } : {}),
        rev: p.rev + 1
      })
      return p
    }),
    // D9b: the fake grew the folders route (no D9 assertion changes).
    projectFolders: jest.fn(async () => {
      calls.push('GET folders')
      net()
      return { roots: [], folders: [] }
    }),
    deleteProject: jest.fn(async (id) => {
      calls.push(`DELETE ${id}`)
      net()
      const n = state.members.filter((m) => m.project_id === id).length
      state.projects = state.projects.filter((p) => p.id !== id)
      state.members = state.members.filter((m) => m.project_id !== id)
      return { deleted: id, members_removed: n }
    }),
    setMembership: jest.fn(async (body) => {
      calls.push(`POST membership ${body.member_id}->${body.project_id}`)
      net()
      const prev = state.members.find((m) => m.profile === body.profile && m.member_id === body.member_id)
      state.members = state.members.filter((m) => m !== prev)
      if (body.project_id)
        state.members.push({
          kind: 'session',
          profile: body.profile,
          member_id: body.member_id,
          project_id: body.project_id
        })
      return {
        member: body.project_id ? { ...body } : null,
        previous_project_id: prev?.project_id ?? null
      }
    }),
    projectChats: jest.fn(async () => {
      calls.push('GET chats')
      net()
      return {
        chats: [
          {
            id: 's-1',
            profile: 'linus',
            title: 'Deploy',
            preview: 'done',
            started_at: 1,
            last_active: 2
          }
        ],
        next: null
      }
    })
  }
  return { state, api }
}

let now = 1_000_000
function setup() {
  const srv = server()
  const cache = memCache()
  const store = new ProjectsStore()
  store.configure({
    api: () => srv.api,
    cache,
    clientRef: () => 'ref_0123456789abcdef',
    now: () => now
  })
  return { srv, cache, store }
}

beforeEach(() => {
  now = 1_000_000
})

describe('load (AC-P12, AC-P16, AC-P20)', () => {
  it('loads, caches, and a second phone with the same owner sees the same list', async () => {
    const { srv, store } = setup()
    await store.load(record)
    expect(store.get(record.id)).toMatchObject({
      status: 'ready',
      staleAt: null
    })
    expect(store.get(record.id).list?.projects.map((p) => p.name)).toEqual(['HQ', 'Zim'])
    // Phone 2: its own store and cache, same server (owner-scoped there).
    const phone2 = new ProjectsStore()
    phone2.configure({
      api: () => srv.api,
      cache: memCache(),
      clientRef: () => 'ref_fedcba9876543210'
    })
    srv.state.members.push({
      kind: 'session',
      profile: 'nick',
      member_id: 'n-1',
      project_id: A
    })
    await phone2.load(record)
    expect(phone2.get(record.id).list?.members).toEqual([{ profile: 'nick', memberId: 'n-1', projectId: A }])
  })

  it('offline: shows the cached copy marked stale; with no cache, an error (never empty)', async () => {
    const { srv, cache, store } = setup()
    await store.load(record)
    srv.state.down = true
    const restarted = new ProjectsStore()
    restarted.configure({
      api: () => srv.api,
      cache,
      clientRef: () => 'ref_0123456789abcdef',
      now: () => now + 5000
    })
    await restarted.load(record)
    expect(restarted.get(record.id)).toMatchObject({
      status: 'ready',
      staleAt: 1_000_000,
      error: 'network'
    })
    const cold = new ProjectsStore()
    cold.configure({
      api: () => srv.api,
      cache: memCache(),
      clientRef: () => 'ref_0123456789abcdef'
    })
    await cold.load(record)
    expect(cold.get(record.id)).toMatchObject({ status: 'error', list: null })
  })

  it('a connector or edge without the routes (plain 404) hides Projects', async () => {
    const { srv, store } = setup()
    ;(srv.api.projects as jest.Mock).mockRejectedValueOnce(new BackendHttpError(404, ''))
    await store.load(record)
    expect(store.get(record.id)).toMatchObject({
      status: 'unsupported',
      list: null
    })
  })
})

describe('moves and Undo (AC-P15)', () => {
  it('moves by the lineage root, updates the index at once, and Undo sends the previous project back', async () => {
    const { srv, store } = setup()
    await store.load(record)
    const row = { profile: 'linus', id: 'tip-2', rootId: 'root-1' }
    expect(await store.move(record, row, A)).toEqual({ previous: null })
    expect(srv.state.members).toEqual([{ kind: 'session', profile: 'linus', member_id: 'root-1', project_id: A }])
    expect(store.get(record.id).list?.members).toContainEqual({
      profile: 'linus',
      memberId: 'root-1',
      projectId: A
    })
    expect(await store.move(record, row, B)).toEqual({ previous: A })
    await store.move(record, row, A) // Undo
    await store.move(record, row, null) // No project
    expect(srv.state.members).toEqual([])
  })

  it('a refusal surfaces as words, not a code', async () => {
    const { srv, store } = setup()
    ;(srv.api.setMembership as jest.Mock).mockRejectedValueOnce(new BackendHttpError(422, 'not_movable'))
    await expect(store.move(record, { profile: 'nick', id: 'bot-nick' }, A)).rejects.toThrow("This chat can't go in a project")
  })
})

describe('new chat in a project (AC-P17)', () => {
  it('files at once when the network is up', async () => {
    const { srv, store, cache } = setup()
    await expect(store.fileNewChat(record, A, 'linus', 'stored-1')).resolves.toBe(true)
    expect(srv.state.members).toEqual([
      {
        kind: 'session',
        profile: 'linus',
        member_id: 'stored-1',
        project_id: A
      }
    ])
    expect(cache.files.has('be1/projects.pending')).toBe(false)
  })

  it('network killed between session.create and the membership call: persisted, retried on the next load, idempotent', async () => {
    const { srv, store, cache } = setup()
    srv.state.down = true
    await expect(store.fileNewChat(record, A, 'linus', 'stored-1')).resolves.toBe(false)
    expect(cache.files.get('be1/projects.pending')).toEqual([{ projectId: A, profile: 'linus', memberId: 'stored-1', firstAt: now }])
    // App restart: a fresh store on the same cache.
    const again = new ProjectsStore()
    again.configure({
      api: () => srv.api,
      cache,
      clientRef: () => 'ref_0123456789abcdef',
      now: () => now + 3600_000
    })
    srv.state.down = false
    await again.load(record)
    expect(srv.state.members).toEqual([
      {
        kind: 'session',
        profile: 'linus',
        member_id: 'stored-1',
        project_id: A
      }
    ])
    expect(again.get(record.id).list?.members).toEqual([{ profile: 'linus', memberId: 'stored-1', projectId: A }])
    expect(cache.files.has('be1/projects.pending')).toBe(false)
    await again.load(record)
    expect(srv.api.calls.filter((c) => c.startsWith('POST membership'))).toHaveLength(2) // the failed try and the one that landed
  })

  it('stops after 24 h, and drops a retry the server refuses for good', async () => {
    const { srv, store, cache } = setup()
    srv.state.down = true
    await store.fileNewChat(record, A, 'linus', 'stored-1')
    srv.state.down = false
    now += RETRY_FOR_MS + 1
    await store.load(record)
    expect(srv.state.members).toEqual([])
    expect(cache.files.has('be1/projects.pending')).toBe(false)

    ;(srv.api.setMembership as jest.Mock).mockRejectedValueOnce(new BackendHttpError(404, 'unknown_project'))
    await store.fileNewChat(record, B, 'linus', 'stored-2')
    expect(cache.files.has('be1/projects.pending')).toBe(false)
  })
})

describe('lifecycle (AC-P19)', () => {
  it('create, archive (gone from the active list), restore, delete keeps the chats on the server', async () => {
    const { srv, store } = setup()
    await store.load(record)
    const made = await store.create(record, { name: 'New one' })
    expect(store.get(record.id).list?.projects.map((p) => p.id)).toContain(made.id)
    const hq = store.get(record.id).list!.projects.find((p) => p.id === A)!
    await store.update(record, hq, { archived: true })
    expect(store.get(record.id).list?.projects.map((p) => p.id)).not.toContain(A)
    await store.loadArchived(record)
    const archived = store.get(record.id).archived!.find((p) => p.id === A)!
    await store.update(record, archived, { archived: false })
    expect(store.get(record.id).list?.projects.map((p) => p.id)).toContain(A)
    srv.state.members.push({
      kind: 'session',
      profile: 'nick',
      member_id: 'n-1',
      project_id: A
    })
    expect(
      await store.remove(
        record,
        store.get(record.id).list!.projects.find((p) => p.id === A)!
      )
    ).toBe(1)
    expect(store.get(record.id).list?.projects.map((p) => p.id)).not.toContain(A)
  })

  it('a stale edit reloads and says "Changed on another device"', async () => {
    const { srv, store } = setup()
    await store.load(record)
    const seen = store.get(record.id).list!.projects.find((p) => p.id === A)!
    srv.state.projects[0].rev = 5 // edited on phone 2
    srv.state.projects[0].name = 'HQ app'
    await expect(store.update(record, seen, { name: 'HQ mobile' })).rejects.toMatchObject({
      code: 'stale_rev',
      message: 'Changed on another device. Check and try again.'
    })
    expect(store.get(record.id).list?.projects.find((p) => p.id === A)?.name).toBe('HQ app')
  })

  it('a duplicate name gets the C.3 line', async () => {
    const { srv, store } = setup()
    ;(srv.api.createProject as jest.Mock).mockRejectedValueOnce(new BackendHttpError(409, 'name_taken'))
    await expect(store.create(record, { name: 'hq' })).rejects.toEqual(new ProjectError('name_taken', 'hq'))
  })
})

/** The project screen's cache writes run against the real vault here: ids are what the connector mints. */
describe('the encrypted content cache (SR-19) as the phone really wires it', () => {
  const MIXED = 'prj_A1b2C3d4E5f6G7h8I9j0Kl' // `prj_` + secrets.token_urlsafe(16)[:22]: mixed case

  function realCache() {
    const secrets = new Map<string, string>()
    return new ContentCache({
      secrets: {
        getItemAsync: async (k: string) => secrets.get(k) ?? null,
        setItemAsync: async (k: string, v: string) => void secrets.set(k, v)
      },
      blobs: new MemoryBlobs(),
      random: (n: number) => new Uint8Array(randomBytes(n))
    })
  }

  it('caches the list and a real mixed-case project id\'s chats page; nothing throws, nothing is lost', async () => {
    const srv = server()
    srv.state.projects.push(proj(MIXED, 'Mixed'))
    const store = new ProjectsStore()
    store.configure({ api: () => srv.api, cache: realCache(), clientRef: () => 'ref_0123456789abcdef', now: () => now })

    await store.load(record)
    expect(store.get(record.id)).toMatchObject({ status: 'ready', staleAt: null, error: '' })
    expect(await store.chats(record, MIXED)).toMatchObject({ chats: [{ id: 's-1' }], next: null })
    // The page came back out of the cache, so the offline copy is real and not a silent no-op.
    expect(await store.cachedChats(record.id, MIXED)).toMatchObject({ chats: [{ id: 's-1' }], at: now })
  })
})

describe('at rest (AC-P23, RC-C6)', () => {
  it('keeps exactly the list, the chats pages and the pending retries; nothing is logged', async () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined)
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    const err = jest.spyOn(console, 'error').mockImplementation(() => undefined)
    const { srv, store, cache } = setup()
    await store.load(record)
    await store.chats(record, A)
    await store.move(record, { profile: 'linus', id: 's-1' }, A)
    srv.state.down = true
    await store.fileNewChat(record, B, 'linus', 'stored-9')
    await store.load(record)
    expect([...cache.files.keys()].sort()).toEqual(['be1/projects.chats.' + A, 'be1/projects.index', 'be1/projects.pending'])
    for (const spy of [log, warn, err]) expect(spy).not.toHaveBeenCalled()
    log.mockRestore()
    warn.mockRestore()
    err.mockRestore()
  })

  it('forget drops the in-memory copy (the files go with contentCache.wipe, AC-65)', async () => {
    const { store } = setup()
    await store.load(record)
    store.forget(record.id)
    expect(store.get(record.id)).toMatchObject({ status: 'idle', list: null })
  })
})
