/**
 * Home's pure model (PRD v1.3 §4, AC-20, AC-10): the merged All agents list, the per-agent waiting
 * badge, and the row time (unchanged from the Chats tab).
 */
import type { SessionSummary } from '../chat/api'
import { agoText, attributeLive, mergeSessions, ownersOf, waitingCount } from './model'

const row = (id: string, lastActive: number, title = id): SessionSummary => ({ id, title, preview: '', lastActive }) as SessionSummary

describe('mergeSessions (AC-20 All agents)', () => {
  it('lists every profile newest first, each row tagged with its profile', () => {
    const out = mergeSessions([
      { profile: 'nick', rows: [row('a', 100), row('b', 300)] },
      { profile: 'linus', rows: [row('c', 200)] }
    ])
    expect(out.map((s) => [s.id, s.profile])).toEqual([
      ['b', 'nick'],
      ['c', 'linus'],
      ['a', 'nick']
    ])
  })

  it('lists a session id seen under two profiles once, under the first', () => {
    const out = mergeSessions([
      { profile: 'nick', rows: [row('x', 5)] },
      { profile: 'linus', rows: [row('x', 5), row('y', 1)] }
    ])
    expect(out.map((s) => `${s.id}:${s.profile}`)).toEqual(['x:nick', 'y:linus'])
  })

  it('breaks time ties by id so the order is stable', () => {
    const out = mergeSessions([{ profile: 'p', rows: [row('b', 1), row('a', 1)] }])
    expect(out.map((s) => s.id)).toEqual(['a', 'b'])
  })

  it('is empty for no profiles', () => {
    expect(mergeSessions([])).toEqual([])
  })
})

describe('waitingCount (the agent face badge)', () => {
  it('counts only sessions waiting on you', () => {
    expect(waitingCount(['waiting', 'running', 'idle', 'waiting'])).toBe(2)
    expect(waitingCount([])).toBe(0)
  })
})

describe('agoText (Chats row time)', () => {
  const now = 1_800_000_000_000
  const s = now / 1000
  it('reads as the old Chats tab did', () => {
    expect(agoText(0, now)).toBe('')
    expect(agoText(s - 10, now)).toBe('just now')
    expect(agoText(s - 5 * 60, now)).toBe('5 min ago')
    expect(agoText(s - 3 * 3600, now)).toBe('3 h ago')
    expect(agoText(s - 2 * 86400, now)).toBe('2 d ago')
    // D9 QA polish 5: relative past a week too (was toLocaleDateString, e.g. "10/25/2026").
    expect(agoText(s - 9 * 86400, now)).toBe('1 wk ago')
    expect(agoText(s - 30 * 86400, now)).toBe('4 wk ago')
    expect(agoText(s - 40 * 86400, now)).toBe('1 mo ago')
    expect(agoText(s - 200 * 86400, now)).toBe('6 mo ago')
    expect(agoText(s - 800 * 86400, now)).toBe('2 yr ago')
  })
})

describe('attributeLive (D7b: active_list carries no profile)', () => {
  const owners = ownersOf([
    { profile: 'linus', rows: [row('a', 1)] },
    { profile: 'nick', rows: [row('b', 2), row('a', 3)] }
  ])

  it('maps stored ids to the first profile that lists them', () => {
    expect([...owners]).toEqual([
      ['a', 'linus'],
      ['b', 'nick']
    ])
  })

  it('splits live statuses by owner, falls back to known chats, and leaves the rest unattributed', () => {
    const live = new Map([
      ['a', 'working'],
      ['b', 'waiting'],
      ['c', 'working'],
      ['z', 'waiting']
    ])
    const { byProfile, unattributed } = attributeLive(live, owners, new Map([['c', 'meredith']]))
    expect(Object.fromEntries(byProfile)).toEqual({ linus: ['working'], nick: ['waiting'], meredith: ['working'] })
    expect(unattributed).toEqual(['z'])
  })

  it('prefers the session list over the phone-known owner', () => {
    const { byProfile } = attributeLive(new Map([['a', 'working']]), owners, new Map([['a', 'nick']]))
    expect([...byProfile.keys()]).toEqual(['linus'])
  })
})
