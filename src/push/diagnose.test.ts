import { CHANNELS } from './channels'
import { age, diagnose, headline, linkLine, receiptLine, type DiagnoseInput } from './diagnose'

const NOW = 1_793_457_005_000
const allDefault = Object.fromEntries(CHANNELS.map((c) => [c.id, c.importance]))

function input(over: Partial<DiagnoseInput> = {}): DiagnoseInput {
  return {
    support: { ok: true, provider: 'fcm' },
    permission: { status: 'granted', canAskAgain: true },
    importances: allDefault,
    battery: { optimised: false, powerSaver: false },
    registrations: [{ name: 'agentbox', state: 'registered' }],
    token: { hash: 'AbCd1234', since: NOW - 3 * 3600_000 },
    now: NOW,
    ...over
  }
}

describe('push diagnostics checks (A6.1)', () => {
  it('all good says so, and shows the token as a hash and an age only', () => {
    const checks = diagnose(input())
    expect(headline(checks)).toEqual({ tone: 'good', text: 'Everything HQ can check on this phone is ready.' })
    expect(checks.find((c) => c.id === 'token')?.value).toBe('AbCd1234 · first seen 3 h ago')
  })

  it('names the first thing that stops a push, in pipeline order', () => {
    expect(headline(diagnose(input({ permission: { status: 'denied', canAskAgain: false } }))).text).toBe('Notification permission: Blocked in Android settings.')
    expect(headline(diagnose(input({ importances: { ...allDefault, 'hq.decisions.urgent': 'none' } }))).text).toBe('Approvals, merges, deploys: Off in Android settings.')
    expect(headline(diagnose(input({ importances: {} }))).tone).toBe('warn')
    expect(headline(diagnose(input({ battery: { optimised: true, powerSaver: false } }))).text).toMatch(/^Battery optimisation: Optimised/)
    expect(headline(diagnose(input({ registrations: [{ name: 'agentbox', state: 'refused' }] }))).text).toBe('agentbox: Refused this phone.')
    expect(headline(diagnose(input({ token: null }))).text).toBe('Push token: None yet.')
  })

  it('reports a channel the user lowered in Android settings', () => {
    const c = diagnose(input({ importances: { ...allDefault, 'hq.alerts': 'low' } })).find((x) => x.id === 'channel:hq.alerts')
    expect(c).toMatchObject({ tone: 'warn', value: 'Low (HQ default: default)' })
  })

  it('explains each receipt in words', () => {
    expect(receiptLine({ t: NOW, w: 'task', e: 'evt_01234567', p: 0, f: 'ok', v: 'posted' }, 0)).toMatchObject({ tone: 'good', detail: 'Background task · event evt_01234567… · normal · fetch ok' })
    expect(receiptLine({ t: NOW, w: 'fg', e: 'evt_01234567', p: 1, f: 'timeout', v: 'posted_fallback' }, 0).title).toMatch(/Shown \(generic: the event fetch failed\)$/)
    expect(receiptLine({ t: NOW, w: 'task', e: '', p: null, f: '-', v: 'not_ours', k: 'b,dataString,e,p,v' }, 0)).toMatchObject({ tone: 'bad', detail: 'Background task · keys b,dataString,e,p,v' })
    expect(receiptLine({ t: NOW, w: 'local', e: '', p: null, f: '-', v: 'posted' }, 0).detail).toBe('Local test')
  })

  it('tells our closes apart from drops', () => {
    expect(linkLine({ t: NOW, b: 'a', by: 'app', c: 1000, r: 'suspend', s: 'background', d: 120 }, 0)).toMatchObject({ title: expect.stringMatching(/HQ closed it \(suspend\)$/), detail: 'Code 1000 · after 2 min · app in background' })
    expect(linkLine({ t: NOW, b: 'a', by: 'remote', c: 1006, r: '', s: 'active', d: 5 }, 0)).toMatchObject({ tone: 'warn', title: expect.stringMatching(/no close frame/) })
  })

  it('ages read naturally', () => {
    expect(age(5_000)).toBe('5 s')
    expect(age(90_000)).toBe('2 min')
    expect(age(3 * 86_400_000)).toBe('3 days')
  })
})
