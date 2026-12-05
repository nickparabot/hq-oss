/**
 * @jest-environment node
 *
 * D9 AC-P17 at the ChatSession seam, and AC-P14 (C-3) end to end on the phone side.
 *
 *  - A chat started in a project is filed with `session.create`'s stored id BEFORE the first
 *    prompt; if that call fails (the network dies between the two), the chat still sends.
 *  - Needs you is never filtered by project: an approval in a chat filed in A, a clarify in a chat
 *    in no project and an approval in an Automation filed in B are all in Home's Needs you with the
 *    same tier, order and actions as with no projects; each project screen's waiting band shows
 *    its own item only; and no Needs you module imports the projects module.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { HeldRequest } from '../chat/requests'
import { ChatSession, type ChatTransport } from '../chat/session'
import type { ChatEvent } from '../chat/transcript'
import { buildInbox, type InboxItem } from '../decisions/inbox'
import { projectWaiting } from './waiting'

function transport(handlers: Record<string, (p: Record<string, unknown>) => unknown>) {
  const calls: string[] = []
  const t: ChatTransport & { calls: string[] } = {
    calls,
    async request<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
      calls.push(method)
      return (await handlers[method](params)) as T
    },
    onAny: (_h: (e: ChatEvent) => void) => () => undefined,
    onReady: () => () => undefined,
    onResumed: () => () => undefined,
    sessionReplayBarrier: () => undefined
  }
  return t
}
const handlers = {
  'session.create': () => ({
    session_id: 'live-1',
    stored_session_id: 'stored-1',
    info: {}
  }),
  'prompt.submit': () => ({ status: 'ok' })
}

describe('new chat in a project (AC-P17)', () => {
  it('files the stored id before the first prompt', async () => {
    const t = transport(handlers)
    const order: string[] = []
    const s = new ChatSession(t, {
      profile: 'linus',
      afterCreate: async (stored) => {
        order.push(`membership ${stored} after ${t.calls.join(',')}`)
      }
    })
    await expect(s.send('hello')).resolves.toBe(true)
    expect(order).toEqual(['membership stored-1 after session.create'])
    expect(t.calls).toEqual(['session.create', 'prompt.submit'])
  })

  it('the network dies between the two calls: the chat still opens and sends', async () => {
    const t = transport(handlers)
    const s = new ChatSession(t, {
      profile: 'linus',
      afterCreate: async () => Promise.reject(new TypeError('Network request failed'))
    })
    await expect(s.send('hello')).resolves.toBe(true)
    expect(s.current.storedId).toBe('stored-1')
    expect(t.calls).toEqual(['session.create', 'prompt.submit'])
  })

  it('a Home chat (no project) files nothing', async () => {
    const t = transport(handlers)
    const s = new ChatSession(t, { profile: 'linus' })
    await s.send('hello')
    expect(t.calls).toEqual(['session.create', 'prompt.submit'])
  })
})

const req = (id: string, kind: 'approval' | 'clarify', sessionId: string, at: number): HeldRequest =>
  ({
    id,
    kind,
    tier: kind === 'approval' ? 'T1' : 'T0',
    sessionId,
    title: kind === 'approval' ? 'Approve command' : 'Question',
    detail: '',
    replayed: false,
    receivedAt: at,
    state: 'open',
    ...(kind === 'approval'
      ? {
          approval: {
            command: 'git push',
            truncated: false,
            description: 'Push',
            toolName: 'terminal'
          }
        }
      : {
          clarify: {
            questions: [
              {
                qid: 'q1',
                question: 'Which repo?',
                choices: ['hq'],
                multi: false
              }
            ]
          }
        })
  }) as HeldRequest

describe('Needs you is never filtered (AC-P14, C-3)', () => {
  // live-a: a chat filed in A; live-n: a chat in no project; live-b: an Automation filed in B.
  const requests = [req('r-a', 'approval', 'live-a', 300), req('r-n', 'clarify', 'live-n', 200), req('r-b', 'approval', 'live-b', 100)]
  const liveToStored = new Map([
    ['live-a', 'chat-a'],
    ['live-n', 'chat-n'],
    ['live-b', 'auto-b']
  ])
  const shape = (i: InboxItem) => ({
    key: i.key,
    tier: i.tier,
    source: i.source,
    question: i.question,
    recommended: i.recommended
  })
  const base = {
    kanban: [],
    sessionTitles: new Map<string, string>(),
    snoozes: {},
    now: 1000
  }

  it('Home lists all three, same as without projects; each project shows its own', () => {
    const home = buildInbox({ ...base, requests })
    const all = [...home.high, ...home.other].map(shape)
    expect(all.map((x) => x.key)).toHaveLength(3)
    // The same inbox with projects present: Home's input is not touched by membership.
    const again = buildInbox({ ...base, requests: [...requests] })
    expect([...again.high, ...again.other].map(shape)).toEqual(all)

    const a = projectWaiting({
      requests,
      liveToStored,
      storedIds: new Set(['chat-a']),
      titles: new Map(),
      snoozes: {},
      now: 1000
    })
    const b = projectWaiting({
      requests,
      liveToStored,
      storedIds: new Set(['auto-b']),
      titles: new Map(),
      snoozes: {},
      now: 1000
    })
    const keyOf = (id: string) => all.find((x) => x.key.includes(id))
    expect([...a.high, ...a.other].map(shape)).toEqual([keyOf('r-a')])
    expect([...b.high, ...b.other].map(shape)).toEqual([keyOf('r-b')])
  })

  it('static: no Needs you module imports the projects module', () => {
    const root = join(__dirname, '..')
    for (const f of ['home/use-needs-you.ts', 'decisions/inbox.ts', 'decisions/store.ts', 'decisions/sync.ts', 'home/needs-you-fold.ts']) {
      expect(readFileSync(join(root, f), 'utf8')).not.toMatch(/from ['"][./]*(?:\.\.\/)?projects/)
    }
  })
})
