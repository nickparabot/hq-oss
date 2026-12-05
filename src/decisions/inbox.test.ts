/**
 * @jest-environment node
 */
import type { HeldRequest } from '../chat/requests'
import { ageText, buildInbox, kanbanItem, requestItem } from './inbox'
import type { NeedsInputItem } from './kanban'
import { parseOptions } from './kanban'

function held(over: Partial<HeldRequest> & Pick<HeldRequest, 'id' | 'kind'>): HeldRequest {
  return {
    tier: over.kind === 'approval' ? 'T1' : over.kind === 'clarify' ? 'T0' : 'RO',
    sessionId: 's1',
    title: 'T',
    detail: '',
    replayed: false,
    receivedAt: 0,
    state: 'open',
    ...over
  }
}

const approval = (id: string, at: number, command = 'rm -rf /tmp/x') =>
  held({ id, kind: 'approval', receivedAt: at, approval: { command, truncated: false, description: 'Clean temp\nmore', toolName: 'terminal', smartDenied: false, canOnce: true, queueId: 'q' } })
const clarify = (id: string, at: number, questions = [{ qid: 'a', question: 'Which env?', choices: ['staging', 'prod'], multi: false }]) => held({ id, kind: 'clarify', receivedAt: at, clarify: { questions } })
const kanban = (taskId: string, blockedAt: number, reason = ''): NeedsInputItem => ({ board: 'main', taskId, title: `Card ${taskId}`, assignee: 'linus', reason, blockedAt, options: reason ? parseOptions(reason) : null })

describe('requestItem', () => {
  it('approval: reason line as the question, never a recommendation (T1)', () => {
    const i = requestItem(approval('a', 1), 'Chat')
    expect(i).toMatchObject({ key: 'req:a', tier: 'T1', question: 'Clean temp', context: 'Chat', recommended: null })
  })

  it('clarify: single question offers the first choice; a batch or multi does not', () => {
    expect(requestItem(clarify('c', 1), '').recommended).toBe('staging')
    expect(
      requestItem(
        clarify('c', 1, [
          { qid: 'a', question: 'x', choices: ['1'], multi: false },
          { qid: 'b', question: 'y', choices: ['2'], multi: false }
        ]),
        ''
      ).recommended
    ).toBeNull()
    expect(requestItem(clarify('c', 1, [{ qid: 'a', question: 'x', choices: ['1', '2'], multi: true }]), '').recommended).toBeNull()
  })

  it('read-only kinds show the title and first detail line', () => {
    expect(requestItem(held({ id: 's', kind: 'sudo', title: 'Sudo password requested', detail: 'apt install x\nmore' }), '').question).toBe('Sudo password requested: apt install x')
  })

  it('version changes when the command changes', () => {
    expect(requestItem(approval('a', 1, 'ls'), '').version).not.toBe(requestItem(approval('a', 1, 'rm'), '').version)
  })
})

describe('kanbanItem', () => {
  it('prompt + recommended option label; context = title · @assignee; seconds → ms', () => {
    const i = kanbanItem(kanban('t1', 7, 'Pick one\nOptions:\n- A: Yes\n- B: No\nRecommended: A'))
    expect(i).toMatchObject({ key: 'kanban:main:t1', tier: 'T0', question: 'Pick one', recommended: 'A: Yes', context: 'Card t1 · @linus', at: 7000 })
  })

  it('no reason → title is the question', () => {
    expect(kanbanItem(kanban('t2', 1)).question).toBe('Card t2')
  })
})

describe('buildInbox (AC-21, AC-22, AC-28)', () => {
  const base = { sessionTitles: new Map([['s1', 'Deploy chat']]), snoozes: {}, now: 100_000 }

  it('high risk first, oldest first inside each group; superseded hidden', () => {
    const v = buildInbox({
      ...base,
      requests: [approval('a2', 50), clarify('c1', 10), approval('a1', 20), held({ id: 'x', kind: 'approval', state: 'superseded' }), held({ id: 'v', kind: 'vault', receivedAt: 30 })],
      kanban: [kanban('k1', 0)]
    })
    expect(v.high.map((i) => i.key)).toEqual(['req:a1', 'req:a2'])
    expect(v.other.map((i) => i.key)).toEqual(['kanban:main:k1', 'req:c1', 'req:v'])
    expect(v.high[0].context).toBe('Deploy chat')
    expect(v.snoozed).toBe(0)
  })

  it('snooze hides until it ends or the content changes', () => {
    const item = requestItem(approval('a1', 1), '')
    const snoozes = { 'req:a1': { until: 200_000, version: item.version } }
    expect(buildInbox({ ...base, snoozes, requests: [approval('a1', 1)], kanban: [] })).toMatchObject({ high: [], snoozed: 1 })
    expect(buildInbox({ ...base, now: 200_000, snoozes, requests: [approval('a1', 1)], kanban: [] }).high).toHaveLength(1)
    expect(buildInbox({ ...base, snoozes, requests: [approval('a1', 1, 'other cmd')], kanban: [] }).high).toHaveLength(1)
  })
})

describe('ageText', () => {
  it.each([
    [0, 'now'],
    [59_000, 'now'],
    [60_000, '1 min'],
    [3_600_000, '1 h'],
    [86_400_000 * 3, '3 d'],
    [-5_000, 'now']
  ])('%d ms → %s', (ms, text) => {
    expect(ageText(0, ms)).toBe(text)
  })
})
