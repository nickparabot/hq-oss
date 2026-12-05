/**
 * @jest-environment node
 */
/**
 * 1a blocking questions, app side (spec §4; connector routes_questions.py).
 *
 *  - parse: the connector's shapes, and nothing the phone invents (a recommendation that names no
 *    option is dropped; a question with options never takes a fact).
 *  - answered shapes: a stored option, or a fact of at most 280 characters (P1-3). Longer text is
 *    a note the connector stores but never injects, so the app never offers it as an answer.
 *  - the flow: decision record first (AC-26), then the answer. A 409 already_answered is
 *    "superseded", a network failure is offline, and Retry is safe because the answer is
 *    write-once on the connector.
 *  - the inbox item is T1 with no countdown, and carries the unsigned label (A1-1).
 */
import { questionKey, clientRef, decisionBody, deliverAnswer, parseQuestion, parseQuestionList, validatedAnswer, UNSIGNED_COPY, type OpenQuestion } from './questions'
import { questionItem } from './inbox'
import { planTap } from '../push/links'
import { parseInbox } from '../push/wire'

const ID = 'q_' + 'a'.repeat(20)

function raw(over: Record<string, unknown> = {}) {
  return {
    question_id: ID,
    board: 'muchiround',
    task_id: 't_46ec46e0',
    profile: 'linus',
    agent: 'linus',
    category: 'prod',
    type: 'blocking',
    blocking_reason: null,
    question: 'Deploy the wallet fix to prod now?',
    options: ['go', 'hold'],
    recommended: 'hold',
    state: 'open',
    allow_fact: false,
    created_at: 1_700_000_000,
    parked_at: 1_700_000_060,
    ...over
  }
}

const q = (over: Record<string, unknown> = {}): OpenQuestion => {
  const parsed = parseQuestion({ question: raw(over) })
  if (!parsed) throw new Error('fixture did not parse')
  return parsed
}

describe('parseQuestion', () => {
  it('keeps the connector shape and converts parked_at to ms', () => {
    const parsed = q()
    expect(parsed).toEqual({
      id: ID,
      board: 'muchiround',
      taskId: 't_46ec46e0',
      profile: 'linus',
      agent: 'linus',
      category: 'prod',
      type: 'blocking',
      blockingReason: null,
      question: 'Deploy the wallet fix to prod now?',
      options: ['go', 'hold'],
      recommended: 'hold',
      at: 1_700_000_060_000,
      allowFact: false,
      taskTitle: ''
    })
  })

  it('never invents a recommendation that names no stored option', () => {
    expect(q({ recommended: 'deploy it' }).recommended).toBeNull()
  })

  it('takes a bare row as well as the {question: …} envelope, and refuses a bad id', () => {
    expect(parseQuestion(raw())?.id).toBe(ID)
    expect(parseQuestion({ question: raw({ question_id: 'nope' }) })).toBeNull()
    expect(parseQuestion({ question: raw({ question: '' }) })).toBeNull()
    expect(parseQuestion(null)).toBeNull()
    expect(parseQuestion({ question: [] })).toBeNull()
  })

  it('caps the option list and drops empty options', () => {
    const many = Array.from({ length: 30 }, (_, i) => `o${i}`)
    expect(q({ options: many }).options).toHaveLength(20)
    expect(q({ options: ['a', '', 'b'] }).options).toEqual(['a', 'b'])
  })

  it('offers a fact only with no options and allow_fact', () => {
    expect(q({ options: [], allow_fact: true }).allowFact).toBe(true)
    expect(q({ options: [], allow_fact: false }).allowFact).toBe(false)
    expect(q({ options: ['go'], allow_fact: true }).allowFact).toBe(false)
  })

  it('parses a list and de-duplicates by id', () => {
    const list = parseQuestionList({ questions: [raw(), raw(), raw({ question_id: 'q_' + 'b'.repeat(20) })] })
    expect(list.map((x) => x.id)).toEqual([ID, 'q_' + 'b'.repeat(20)])
    expect(parseQuestionList({})).toEqual([])
    expect(parseQuestionList(null)).toEqual([])
  })
})

describe('validatedAnswer (P1-3)', () => {
  it('accepts a stored option, and only a stored option, when options exist', () => {
    expect(validatedAnswer(q(), 'go')).toEqual({ kind: 'option', text: 'go' })
    expect(validatedAnswer(q(), 'deploy it')).toBeNull()
    expect(validatedAnswer(q(), '  hold  ')).toEqual({ kind: 'option', text: 'hold' })
    expect(validatedAnswer(q(), '')).toBeNull()
  })

  it('accepts a fact of at most 280 characters when the question allows one', () => {
    const f = q({ options: [], allow_fact: true })
    expect(validatedAnswer(f, '4f2c1ab')).toEqual({ kind: 'fact', text: '4f2c1ab' })
    expect(validatedAnswer(f, 'x'.repeat(280))).toEqual({ kind: 'fact', text: 'x'.repeat(280) })
    expect(validatedAnswer(f, 'x'.repeat(281))).toBeNull()
    expect(validatedAnswer(q({ options: [], allow_fact: false }), 'anything')).toBeNull()
  })
})

describe('the two calls (AC-26, A1-3)', () => {
  const responses: Record<string, unknown> = {
    '/decisions': { decision_id: 'dec_' + 'z'.repeat(22) },
    [`/questions/${ID}/answer`]: { question: {}, created: true, comment_posted: true, unblocked: true }
  }
  function transport(over: { record?: () => Promise<unknown>; answer?: () => Promise<unknown> } = {}) {
    const calls: { path: string; body: unknown }[] = []
    return {
      calls,
      recordDecision: async (body: Record<string, unknown>) => {
        calls.push({ path: '/decisions', body })
        return over.record ? over.record() : responses['/decisions']
      },
      answerQuestion: async (id: string, body: Record<string, unknown>) => {
        calls.push({ path: `/questions/${id}/answer`, body })
        return over.answer ? over.answer() : responses[`/questions/${id}/answer`]
      },
      question: async () => ({})
    }
  }

  it('records the decision first, then delivers the same choice', async () => {
    const t = transport()
    const r = await deliverAnswer(t, q(), 'go', clientRef(ID, 1))
    expect(r).toEqual({ status: 'delivered', commentPosted: true, unblocked: true })
    expect(t.calls.map((c) => c.path)).toEqual(['/decisions', `/questions/${ID}/answer`])
    expect(t.calls[0].body).toMatchObject({
      item_kind: 'question',
      item_ref: questionKey(ID),
      profile: 'linus',
      chosen: 'go',
      options_snapshot: ['go', 'hold'],
      recommended: 'hold'
    })
    expect(typeof (t.calls[0].body as { client_ref: string }).client_ref).toBe('string')
    expect(t.calls[1].body).toMatchObject({ decision_id: 'dec_' + 'z'.repeat(22), answer: 'go', answer_kind: 'option' })
  })

  it('keeps a fact within the bound', async () => {
    const t = transport()
    await deliverAnswer(t, q({ options: [], allow_fact: true }), 'x'.repeat(281), clientRef(ID, 1))
    expect(t.calls).toEqual([]) // refused before either call
  })

  it('sends nothing when the decision cannot be recorded', async () => {
    const t = transport({ record: async () => ({}) })
    const r = await deliverAnswer(t, q(), 'go', clientRef(ID, 1))
    expect(r).toEqual({ status: 'failed', error: 'The decision was not recorded. Nothing was sent.' })
    expect(t.calls.map((c) => c.path)).toEqual(['/decisions'])
  })

  it('maps a 409 already_answered to superseded, and a network failure to offline', async () => {
    const answered = Object.assign(new Error('already'), { status: 409, code: 'already_answered' })
    const t = transport({ answer: async () => Promise.reject(answered) })
    expect(await deliverAnswer(t, q(), 'go', clientRef(ID, 1))).toEqual({ status: 'superseded' })
    const offline = transport({ answer: async () => Promise.reject(new Error('offline')) })
    expect(await deliverAnswer(offline, q(), 'go', clientRef(ID, 1))).toEqual({ status: 'offline' })
  })

  it('builds a url-safe client_ref that is unique per tap', () => {
    const a = clientRef(ID, 1)
    const b = clientRef(ID, 2)
    expect(a).not.toEqual(b)
    expect(a).toMatch(/^[A-Za-z0-9_-]{8,64}$/)
    expect(decisionBody(q(), 'go', a).client_ref).toBe(a)
  })
})

describe('the inbox item', () => {
  it('is high risk, has no countdown field, and carries the unsigned label in its version', () => {
    const item = questionItem(q())
    expect(item.key).toBe(questionKey(ID))
    expect(item.source).toBe('question')
    expect(item.tier).toBe('T1')
    expect(item.question).toBe('Deploy the wallet fix to prod now?')
    expect(item.context).toBe('muchiround · @linus · prod')
    expect(item.questionPayload?.id).toBe(ID)
    const blob = JSON.stringify(item)
    for (const word of ['countdown', 'expiresAt', 'deadline']) expect(blob).not.toMatch(new RegExp(word, 'i'))
    expect(UNSIGNED_COPY).toBe('answered via HQ (unsigned, pre-1-sec)')
  })

  it('shows a single-option question as the recommended default', () => {
    expect(questionItem(q({ options: ['go'], recommended: 'go' })).recommended).toBe('go')
    expect(questionItem(q()).recommended).toBeNull()
  })
})

describe('remote wire + tap plan', () => {
  const inboxRow = {
    item_ref: `question:${ID}`,
    event_id: null,
    kind: 'question',
    tier: 'T1',
    source: 'question',
    profile: 'linus',
    opened_at: 1_700_000_060,
    target: { type: 'question', question_id: ID, board: 'muchiround', task_id: 't_46ec46e0' },
    question: { question: 'Deploy the wallet fix to prod now?', options: ['go', 'hold'], category: 'prod' }
  }

  it('keeps a question item from GET inbox instead of dropping it as unknown', () => {
    const parsed = parseInbox({ backend_id: 'bk_123456', items: [inboxRow] })
    expect(parsed).not.toBeNull()
    const item = parsed!.items[0]
    expect(item.kind).toBe('question')
    expect(item.source).toBe('question')
    expect(item.tier).toBe('T1')
    expect(item.target).toEqual({ type: 'question', questionId: ID, board: 'muchiround', taskId: 't_46ec46e0' })
    expect(item.question).toEqual(inboxRow.question)
  })

  it('opens the question, not the card, when its event is tapped', () => {
    expect(planTap({
      eventId: 'e_12345678',
      kind: 'question',
      channel: 'hq.decisions.urgent',
      priority: 1,
      createdAt: 0,
      profile: 'linus',
      target: { type: 'question', questionId: ID, board: 'muchiround', taskId: 't_46ec46e0' },
      state: 'open',
      silenced: false,
      rolledUp: 0,
      openDecisions: 1
    })).toEqual({ kind: 'question', questionId: ID })
  })
})
