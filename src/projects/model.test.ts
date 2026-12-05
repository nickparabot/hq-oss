/**
 * D9 HQ Projects, the pure side (spec Part C): parsing, the membership index on the lineage root
 * (AC-P22), the strip order and counts (AC-P12, C.6 agent filter), the tag (AC-P13), the chip's
 * spoken label (AC-P23), search (AC-P21) and the refusal lines (C.3, C.4).
 */
import { listSessions, type Rpc } from '../chat/api'
import {
  chipA11y,
  cleanName,
  currentProjectOf,
  facesOf,
  markOf,
  memberIndex,
  parseProjectChats,
  parseProjectList,
  rowKey,
  searchProjects,
  stripChips,
  tagName,
  errorLine,
  type ProjectList
} from './model'

const A = 'prj_AAAAAAAAAAAAAAAAAAAAAA'
const B = 'prj_BBBBBBBBBBBBBBBBBBBBBB'
const C = 'prj_CCCCCCCCCCCCCCCCCCCCCC'

const RAW = {
  projects: [
    {
      id: A,
      name: 'HQ',
      emoji: '📱',
      color: '',
      archived: false,
      rev: 3,
      created_at: 1,
      updated_at: 2,
      member_count: 2
    },
    {
      id: B,
      name: 'Zim platform',
      emoji: '',
      color: 'teal',
      archived: false,
      rev: 1,
      created_at: 1,
      updated_at: 2,
      member_count: 1
    },
    {
      id: C,
      name: 'Old',
      emoji: '',
      color: '',
      archived: true,
      rev: 1,
      created_at: 1,
      updated_at: 2,
      member_count: 1
    },
    { id: 'prj_short', name: 'Bad id' },
    { id: 'prj_DDDDDDDDDDDDDDDDDDDDDD', name: '\u200b\u202e' }
  ],
  members: [
    { kind: 'session', profile: 'linus', member_id: 'root-1', project_id: A },
    { kind: 'session', profile: 'nick', member_id: 'n-1', project_id: A },
    { kind: 'session', profile: 'nick', member_id: 'n-2', project_id: B },
    { kind: 'session', profile: 'meredith', member_id: 'm-1', project_id: C },
    { kind: 'room', profile: 'nick', member_id: 'r-1', project_id: A },
    { kind: 'session', profile: '../etc', member_id: 'x', project_id: A },
    {
      kind: 'session',
      profile: 'nick',
      member_id: 'n-9',
      project_id: 'prj_unknownunknownunkno'
    }
  ],
  limits: { active: 30, total: 100, members: 2000 }
}

const list = parseProjectList(RAW) as ProjectList

describe('parsing (C.3, C.7)', () => {
  it('keeps well-formed projects and members of known projects only', () => {
    expect(list.projects.map((p) => p.id)).toEqual([A, B, C])
    expect(list.members).toEqual([
      { profile: 'linus', memberId: 'root-1', projectId: A },
      { profile: 'nick', memberId: 'n-1', projectId: A },
      { profile: 'nick', memberId: 'n-2', projectId: B },
      { profile: 'meredith', memberId: 'm-1', projectId: C }
    ])
    expect(list.limits).toEqual({ active: 30, total: 100, members: 2000 })
    expect(parseProjectList({})).toBeNull()
  })

  it('cleans control and format characters out of names (C.3, Anton A-4)', () => {
    expect(cleanName('  H\u200bQ \n  app\u202e ')).toBe('HQ app')
  })

  it('reads the project chats page, the lineage root and an opaque cursor', () => {
    const page = parseProjectChats({
      chats: [
        {
          id: 'tip-2',
          _lineage_root_id: 'root-1',
          profile: 'linus',
          title: 'T',
          preview: 'P',
          started_at: 10,
          last_active: 20,
          archived: false,
          source: 'hq'
        },
        { id: 'bad id', profile: 'x' }
      ],
      next: 'opaque.cursor'
    })
    expect(page?.chats).toHaveLength(1)
    expect(page?.chats[0]).toMatchObject({
      id: 'tip-2',
      rootId: 'root-1',
      profile: 'linus',
      lastActive: 20,
      source: 'hq'
    })
    expect(page?.next).toBe('opaque.cursor')
  })
})

describe('membership (AC-P13, AC-P22)', () => {
  it('matches on the lineage root when present, otherwise the id; archived projects give no tag', () => {
    const idx = memberIndex(list)
    expect(idx.get(rowKey({ profile: 'linus', id: 'tip-2', rootId: 'root-1' }))?.id).toBe(A)
    expect(idx.get(rowKey({ profile: 'nick', id: 'n-1' }))?.id).toBe(A)
    // Same id under another profile is another chat.
    expect(idx.get(rowKey({ profile: 'linus', id: 'n-1' }))).toBeUndefined()
    // Archived project C: still a member (Move sheet tick), but no tag.
    expect(idx.get(rowKey({ profile: 'meredith', id: 'm-1' }))).toBeUndefined()
    expect(currentProjectOf(list, { profile: 'meredith', id: 'm-1' })).toBe(C)
  })

  it('a compressed chat (new tip id, same root, as session.list returns it) stays filed (AC-P22)', async () => {
    const rpc: Rpc = {
      request: (async () => ({
        sessions: [
          {
            id: 'tip-3',
            _lineage_root_id: 'root-1',
            title: 'Compressed',
            started_at: 5
          }
        ]
      })) as Rpc['request']
    }
    const [row] = await listSessions(rpc, 'linus')
    expect(row.rootId).toBe('root-1')
    expect(memberIndex(list).get(rowKey({ ...row, profile: 'linus' }))?.id).toBe(A)
  })
})

describe('the strip (AC-P12, C.6)', () => {
  const rows = [
    { profile: 'linus', id: 'tip-2', rootId: 'root-1', lastActive: 100 },
    { profile: 'nick', id: 'n-1', lastActive: 50 },
    { profile: 'nick', id: 'n-2', lastActive: 300 }
  ]
  it('active projects only; waiting first, then latest activity', () => {
    expect(stripChips(list, rows, new Map(), '').map((c) => c.project.id)).toEqual([B, A])
    const waiting = stripChips(list, rows, new Map([['n-1', 'waiting']]), '')
    expect(waiting.map((c) => [c.project.id, c.waiting])).toEqual([
      [A, 1],
      [B, 0]
    ])
  })
  it('the agent filter narrows counts and dims chips with none of that agent’s chats', () => {
    const chips = stripChips(list, rows, new Map(), 'linus')
    expect(chips.find((c) => c.project.id === A)).toMatchObject({
      chats: 1,
      dimmed: false
    })
    expect(chips.find((c) => c.project.id === B)).toMatchObject({
      chats: 0,
      dimmed: true
    })
  })
  it('no list, no chips', () => {
    expect(stripChips(null, rows, new Map(), '')).toEqual([])
  })
})

describe('display', () => {
  it('the mark is the emoji, else the first letter on the colour (slate by default)', () => {
    expect(markOf({ emoji: '📱', name: 'HQ', color: '' })).toEqual({
      kind: 'emoji',
      text: '📱'
    })
    expect(markOf({ emoji: '', name: 'zim', color: '' })).toEqual({
      kind: 'letter',
      text: 'Z',
      color: 'slate'
    })
  })
  it('the tag cuts the name to 16 characters, never splitting an emoji (AC-P13)', () => {
    expect(tagName('HQ')).toBe('HQ')
    expect(Array.from(tagName('A very long project name indeed'))).toHaveLength(16)
    expect(tagName('😀'.repeat(20)).startsWith('😀'.repeat(15))).toBe(true)
  })
  it('the chip reads "<name> project, <n> chats[, <m> waiting on you]" (AC-P23)', () => {
    expect(chipA11y('HQ', 1, 0)).toBe('HQ project, 1 chat')
    expect(chipA11y('HQ', 14, 2)).toBe('HQ project, 14 chats, 2 waiting on you')
  })
  it('header faces: up to 3, then +n', () => {
    expect(facesOf(['a', 'b', 'a', 'c', 'd', 'e'].map((profile) => ({ profile })))).toEqual({ faces: ['a', 'b', 'c'], more: 2 })
  })
  it('search matches active project names only (AC-P21)', () => {
    expect(searchProjects(list, 'zim').map((p) => p.id)).toEqual([B])
    expect(searchProjects(list, 'old')).toEqual([])
    expect(searchProjects(list, ' ')).toEqual([])
  })
  it('refusal codes in plain words (C.3, C.4)', () => {
    expect(errorLine('name_taken', 'HQ')).toBe('A project called HQ already exists')
    expect(errorLine('limit_projects')).toBe('Archive a project first')
    expect(errorLine('stale_rev')).toBe('Changed on another device. Check and try again.')
  })
})
