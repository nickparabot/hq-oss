/**
 * @jest-environment node
 */
/**
 * Offer cards, app side (spec `product/deliverables/2026-11-12-hq-offer-card-spec.md`; connector
 * `routes_offers.py`).
 *
 *  - parse: the connector's shapes, and nothing the phone invents (a bad id or an empty ask is not
 *    an offer; the action line is mirrored only when the payload omits one).
 *  - the closed action vocabulary (O-4): only `start_card | create_card` parse, and the action line
 *    is exactly what Accept will take.
 *  - the flow (AC-OF-13): decision record first with `item_kind = "offer"`, then the answer. A 409
 *    already_answered is "superseded", a network failure is offline, a third snooze is refused.
 *  - the group fold (AC-OF-2/3): absent at 0, expanded at 1–3, collapsed above; never T1.
 *  - the row carries tier `O`, so no `if (tier === 'T1')` can catch an offer by accident (O-13).
 */
import {
  answerBody,
  chosenValue,
  clientRef,
  declineReasons,
  defaultActionLine,
  deliverOfferAnswer,
  evidenceLine,
  offerDecisionBody,
  offerGroupFold,
  offerKey,
  parseOffer,
  parseOfferList,
  type Offer
} from './offer'
import { buildInbox, offerItem } from '../decisions/inbox'

const ID = 'off_' + 'a'.repeat(16)

function raw(over: Record<string, unknown> = {}) {
  return {
    id: ID,
    profile: 'linus',
    offer_source: 'agent',
    trigger: 'follow_up',
    evidence: { type: 'brief', ref: 'brief:brf_9xQ2abcdefghijkl', label: 'Daily 2026-11-12' },
    ask: 'Chase Ayanda for the salon photos',
    why: "Monday's brief listed it as due Wednesday; nothing has moved",
    action: 'create_card',
    card: null,
    card_title: 'Chase Ayanda for the salon photos',
    created_at: 1_700_000_000,
    expires_at: 1_700_259_200,
    state: 'open',
    action_line: 'Accept: create a card and start it',
    snooze_count: 0,
    snoozed_until: null,
    ...over
  }
}

const o = (over: Record<string, unknown> = {}): Offer => {
  const parsed = parseOffer({ offer: raw(over) })
  if (!parsed) throw new Error('fixture did not parse')
  return parsed
}

describe('parseOffer', () => {
  it('keeps the connector shape and converts seconds to ms', () => {
    expect(o()).toEqual({
      id: ID,
      profile: 'linus',
      offerSource: 'agent',
      trigger: 'follow_up',
      evidence: { type: 'brief', ref: 'brief:brf_9xQ2abcdefghijkl', label: 'Daily 2026-11-12' },
      ask: 'Chase Ayanda for the salon photos',
      why: "Monday's brief listed it as due Wednesday; nothing has moved",
      action: 'create_card',
      cardBoard: '',
      cardTaskId: '',
      cardTitle: 'Chase Ayanda for the salon photos',
      createdAt: 1_700_000_000_000,
      expiresAt: 1_700_259_200_000,
      state: 'open',
      actionLine: 'Accept: create a card and start it',
      snoozeCount: 0,
      snoozedUntil: null
    })
  })

  it('reads a start_card payload with its board and task', () => {
    const parsed = o({ action: 'start_card', card: { board: 'muchiround', task_id: 't_4f21' }, action_line: 'Accept: start muchiround · t_4f21 now' })
    expect(parsed.action).toBe('start_card')
    expect(parsed.cardBoard).toBe('muchiround')
    expect(parsed.cardTaskId).toBe('t_4f21')
    expect(parsed.actionLine).toBe('Accept: start muchiround · t_4f21 now')
  })

  it('refuses a payload with a bad id or an empty ask', () => {
    expect(parseOffer({ offer: raw({ id: 'nope' }) })).toBeNull()
    expect(parseOffer({ offer: raw({ ask: '   ' }) })).toBeNull()
    expect(parseOffer(null)).toBeNull()
  })

  it('never lets an unknown action through (O-4: closed vocabulary)', () => {
    // Anything that is not `start_card` parses as create_card — there is no third value.
    expect(o({ action: 'merge_it' }).action).toBe('create_card')
  })

  it('mirrors the action line only when the payload omits one', () => {
    expect(o({ action_line: '' }).actionLine).toBe('Accept: create a card and start it')
    expect(defaultActionLine('start_card', 'muchiround', 't_4f21')).toBe('Accept: start muchiround · t_4f21 now')
  })

  it('clamps the ask and the why to the connector bounds', () => {
    const long = 'x'.repeat(500)
    const parsed = o({ ask: long, why: long })
    expect(parsed.ask.length).toBe(140)
    expect(parsed.why.length).toBe(200)
  })
})

describe('parseOfferList', () => {
  it('dedupes by id and defaults enabled true', () => {
    const list = parseOfferList({ offers: [raw(), raw()] })
    expect(list.offers).toHaveLength(1)
    expect(list.enabled).toBe(true)
  })

  it('carries the kill switch', () => {
    expect(parseOfferList({ offers: [raw()], enabled: false }).enabled).toBe(false)
    expect(parseOfferList(null).offers).toEqual([])
  })
})

describe('evidence and keys', () => {
  it('renders the evidence line for a brief and a card', () => {
    expect(evidenceLine(o())).toBe('Brief · Daily 2026-11-12')
    expect(evidenceLine(o({ evidence: { type: 'task', ref: 'task:muchiround:t_4f21', label: 'muchiround · t_4f21' } }))).toBe('Board · muchiround · t_4f21')
  })

  it('keys an offer by its id', () => {
    expect(offerKey(ID)).toBe(`offer:${ID}`)
  })
})

describe('decline reasons', () => {
  it('offers the four scoped reasons (O-5)', () => {
    const reasons = declineReasons('Linus')
    expect(reasons.map((r) => r.key)).toEqual(['not_now', 'wrong_approach', 'already_done', 'never'])
    expect(reasons[1].explain).toContain('Linus')
  })

  it('maps a choice to the connector payload value', () => {
    expect(chosenValue('accept')).toBe('accept')
    expect(chosenValue('decline', 'not_now')).toBe('decline:not_now')
    expect(chosenValue('snooze', null, 2)).toBe('snooze:2')
  })
})

describe('the answer flow (AC-OF-13)', () => {
  const transport = (over: Partial<Record<'recordDecision' | 'answerOffer', (arg?: unknown) => Promise<unknown>>> = {}) => ({
    recordDecision: jest.fn(async () => ({ decision_id: 'dec_' + 'b'.repeat(22) })),
    answerOffer: jest.fn(async () => ({ card_id: null })),
    ...over
  })

  it('writes item_kind=offer and item_ref=offer:<id> before delivering', async () => {
    const t = transport()
    const r = await deliverOfferAnswer(t as never, o(), 'accept', clientRef(ID, 1), {})
    expect(r.status).toBe('delivered')
    expect(t.recordDecision).toHaveBeenCalledWith(expect.objectContaining({ item_kind: 'offer', item_ref: `offer:${ID}`, chosen: 'accept' }))
    expect(t.answerOffer).toHaveBeenCalledWith(ID, expect.objectContaining({ choice: 'accept', decision_id: 'dec_' + 'b'.repeat(22) }))
  })

  it('carries the decline reason and the optional note', async () => {
    const t = transport()
    await deliverOfferAnswer(t as never, o(), 'decline', clientRef(ID, 2), { reason: 'wrong_approach', note: 'Try the archive' })
    expect(t.recordDecision).toHaveBeenCalledWith(expect.objectContaining({ chosen: 'decline:wrong_approach', free_text: 'Try the archive' }))
    expect(t.answerOffer).toHaveBeenCalledWith(ID, expect.objectContaining({ reason: 'wrong_approach', note: 'Try the archive' }))
  })

  it('refuses a third snooze without calling the connector', async () => {
    const t = transport()
    const r = await deliverOfferAnswer(t as never, o({ snooze_count: 2 }), 'snooze', clientRef(ID, 3), { snooze: 2 })
    expect(r).toEqual({ status: 'failed', error: 'This offer has been snoozed twice. Accept or decline it.' })
    expect(t.recordDecision).not.toHaveBeenCalled()
  })

  it('reads a 409 already_answered as superseded, and a network failure as offline', async () => {
    const s = transport({ answerOffer: async () => { throw Object.assign(new Error('x'), { status: 409, code: 'already_answered' }) } })
    expect((await deliverOfferAnswer(s as never, o(), 'accept', clientRef(ID, 4))).status).toBe('superseded')
    const off = transport({ recordDecision: async () => { throw Object.assign(new Error('net'), { status: 0 }) } })
    expect((await deliverOfferAnswer(off as never, o(), 'accept', clientRef(ID, 5))).status).toBe('offline')
  })

  it('keeps the record and fails softly when the delivery is refused', async () => {
    const t = transport({ answerOffer: async () => { throw Object.assign(new Error('x'), { status: 500 }) } })
    const r = await deliverOfferAnswer(t as never, o(), 'accept', clientRef(ID, 6))
    expect(r.status).toBe('failed')
    expect(t.recordDecision).toHaveBeenCalled()
  })

  it('builds the exact delivery body the connector validates', () => {
    expect(answerBody('accept', 'dec_x')).toEqual({ decision_id: 'dec_x', choice: 'accept' })
    expect(answerBody('decline', 'dec_x', { reason: 'never' })).toEqual({ decision_id: 'dec_x', choice: 'decline', reason: 'never' })
    expect(answerBody('snooze', 'dec_x', { snooze: 1 })).toEqual({ decision_id: 'dec_x', choice: 'snooze', snooze: 1 })
  })

  it('puts the snapshot, source and evidence inside question_snapshot (no new decision columns)', () => {
    const body = offerDecisionBody(o(), 'accept', clientRef(ID, 7))
    const snap = JSON.parse(String(body.question_snapshot)) as Record<string, unknown>
    expect(snap.offer_source).toBe('agent')
    expect(snap.evidence_ref).toBe('brief:brf_9xQ2abcdefghijkl')
    expect(body.options_snapshot).toEqual(['accept', 'decline', 'snooze'])
    expect(body.free_text).toBeUndefined()
  })
})

describe('the inbox item and the group', () => {
  it('is tier O, source offer, and is never high or other (O-1, O-13)', () => {
    const item = offerItem(o())
    expect(item.tier).toBe('O')
    expect(item.source).toBe('offer')
    expect(item.key).toBe(`offer:${ID}`)
    const view = buildInbox({ requests: [], kanban: [], offers: [o()], sessionTitles: new Map(), snoozes: {}, now: Date.now() })
    expect(view.high).toEqual([])
    expect(view.other).toEqual([])
    expect(view.offers).toHaveLength(1)
    expect(view.snoozed).toBe(0)
  })

  it('lists only open and snoozed offers, newest first', () => {
    const a = o({ id: 'off_' + 'a'.repeat(16), created_at: 100 })
    const b = o({ id: 'off_' + 'b'.repeat(16), created_at: 200 })
    const done = o({ id: 'off_' + 'c'.repeat(16), state: 'accepted', created_at: 300 })
    const view = buildInbox({ requests: [], kanban: [], offers: [a, b, done], sessionTitles: new Map(), snoozes: {}, now: Date.now() })
    expect(view.offers.map((i) => i.offerPayload?.id)).toEqual(['off_' + 'b'.repeat(16), 'off_' + 'a'.repeat(16)])
  })

  it('folds: absent at 0, expanded at 1–3, collapsed above (AC-OF-2/3)', () => {
    expect(offerGroupFold(0)).toBe('absent')
    expect(offerGroupFold(1)).toBe('expanded')
    expect(offerGroupFold(3)).toBe('expanded')
    expect(offerGroupFold(4)).toBe('collapsed')
  })
})
