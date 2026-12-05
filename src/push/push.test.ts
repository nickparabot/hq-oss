import { BackendHttpError } from '../backends/client'
import type { BackendRecord, KeyValueStore } from '../backends/store'
import { CHANNELS, CHANNEL_IDS, fallbackChannel } from './channels'
import { appLinkRoute, eventPath, planTap } from './links'
import { fetchResult, handleHint, notificationId, registrationSig, syncRegistration, type EventApi, type HandleTrace, type LocalNotification } from './pipeline'
import { collapse, decide, defaultPrefs, enabledChannels, inQuietHours, muteUntil, normalisePrefs, renderEvent, renderFallback, safeNickname } from './policy'
import { PrefsStore, PushBook } from './store'
import { parseEvent, parseHint, parseInbox, type PushEvent } from './wire'

/** Not a real FCM token: a recognisable fake (keeps the secret scan quiet). */
const FAKE_FCM_TOKEN = 'fake-fcm-token-' + 'x'.repeat(16)

class MemKV implements KeyValueStore {
  data = new Map<string, string>()
  async getItemAsync(k: string) {
    return this.data.get(k) ?? null
  }
  async setItemAsync(k: string, v: string) {
    this.data.set(k, v)
  }
  async deleteItemAsync(k: string) {
    this.data.delete(k)
  }
}

const B = 'AbCdEfGhIjKlMnOpQrStUv' // 22 chars, relay id shape
const B2 = 'ZyXwVuTsRqPoNmLkJiHgFe'
const E = 'evt_0123456789abcdef'

/**
 * What expo-notifications 58 really hands JS on Android (RemoteMessageSerializer.toBundle): the
 * whole RemoteMessage, and in its `data` a `dataString` key the sender never set (= data["body"],
 * null for HQ). The background task gets this object; the foreground listener gets it as
 * `notification.request.trigger.remoteMessage`. A6.1 root cause: parseHint refused it.
 */
function androidRemoteMessage(map: Record<string, string>, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    collapseKey: 'com.example.hq.preview',
    data: { ...map, dataString: null },
    from: '123456789012',
    messageId: '0:1793457005000000%abcdef',
    messageType: null,
    notification: null,
    originalPriority: 1,
    priority: 1,
    sentTime: 1_793_457_005_000,
    to: null,
    ttl: 2_419_200,
    ...extra
  }
}

function record(id: string, extra: Partial<BackendRecord> = {}): BackendRecord {
  return { id, origin: `https://${id}.example`, deviceId: `dev-${id}`, label: 'Kuda phone', name: 'Kuda phone', profile: 'default', status: 'active', pairedAt: 0, fingerprint: '', securityLevel: 'strongbox', approvalKey: true, ...extra }
}

function event(over: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    v: 1,
    event_id: E,
    backend_id: B,
    kind: 'approval',
    channel: 'hq.decisions.urgent',
    tier: 'T1',
    priority: 1,
    created_at: 1_800_000_000,
    profile: 'linus',
    target: { type: 'session', session_id: 'sess-1' },
    state: 'open',
    resolution: null,
    silenced: false,
    rolled_up: 0,
    open_decisions: 1,
    ...over
  }
}

describe('channels (AC-77, AC-40)', () => {
  it('matches the PRD 8.2 table and the connector ids', () => {
    expect(CHANNEL_IDS).toEqual(['hq.decisions.urgent', 'hq.decisions', 'hq.alerts', 'hq.turns', 'hq.briefs', 'hq.board', 'hq.security'])
    const imp = Object.fromEntries(CHANNELS.map((c) => [c.id, c.importance]))
    expect(imp).toEqual({ 'hq.decisions.urgent': 'high', 'hq.decisions': 'default', 'hq.alerts': 'default', 'hq.turns': 'low', 'hq.briefs': 'low', 'hq.board': 'min', 'hq.security': 'high' })
    expect(CHANNELS.filter((c) => !c.defaultOn).map((c) => c.id)).toEqual(['hq.board'])
    expect(CHANNELS.filter((c) => c.mandatory).map((c) => c.id)).toEqual(['hq.security'])
    expect(CHANNELS.every((c) => c.ios)).toBe(true)
    expect(CHANNELS.some((c) => /hermes/i.test(c.name))).toBe(false)
  })
  it('falls back by the priority bit (AC-39a)', () => {
    expect(fallbackChannel(1)).toBe('hq.decisions.urgent')
    expect(fallbackChannel(0)).toBe('hq.decisions')
  })
})

describe('parseHint (SR-14: exactly {v,b,e,p})', () => {
  it('accepts the relay map, as data, nested or as dataString', () => {
    const map = { v: '1', b: B, e: E, p: '1' }
    expect(parseHint(map)).toEqual({ b: B, e: E, p: 1 })
    expect(parseHint({ data: { ...map, p: '0' } })).toEqual({ b: B, e: E, p: 0 })
    expect(parseHint({ dataString: JSON.stringify(map) })).toEqual({ b: B, e: E, p: 1 })
  })
  it('A6.1: accepts the real Android RemoteMessage (task payload and foreground trigger)', () => {
    const map = { v: '1', b: B, e: E, p: '0' }
    expect(parseHint(androidRemoteMessage(map))).toEqual({ b: B, e: E, p: 0 })
    // The serializer's null dataString alone, without the wrapper.
    expect(parseHint({ ...map, dataString: null })).toEqual({ b: B, e: E, p: 0 })
    expect(parseHint({ ...map, dataString: undefined })).toEqual({ b: B, e: E, p: 0 })
  })
  it('A6.1: still refuses a sender that adds text, even in the Android wrapper', () => {
    const map = { v: '1', b: B, e: E, p: '1' }
    // A `body` key: the serializer copies it into dataString, and `body` itself is a fifth key.
    expect(parseHint({ ...androidRemoteMessage(map), data: { ...map, body: 'Approve rm -rf', dataString: 'Approve rm -rf' } })).toBeNull()
    expect(parseHint({ ...androidRemoteMessage(map), data: { ...map, title: 'hi', dataString: null } })).toBeNull()
    // A notification block next to the data is ignored, never rendered (AC-39a): the hint is still the data.
    expect(parseHint(androidRemoteMessage(map, { notification: { title: 'Approve rm -rf', body: 'x' } }))).toEqual({ b: B, e: E, p: 1 })
  })
  it('drops anything else, including text from a sender', () => {
    expect(parseHint({ v: '1', b: B, e: E, p: '1', title: 'Approve rm -rf' })).toBeNull()
    expect(parseHint({ v: '2', b: B, e: E, p: '1' })).toBeNull()
    expect(parseHint({ v: '1', b: 'agentbox.example', e: E, p: '1' })).toBeNull()
    expect(parseHint({ v: '1', b: B, e: 'x', p: '1' })).toBeNull()
    expect(parseHint({ v: '1', b: B, e: E, p: '2' })).toBeNull()
    expect(parseHint({ dataString: '{' })).toBeNull()
    expect(parseHint(null)).toBeNull()
  })
})

describe('parseEvent / parseInbox', () => {
  it('parses a v1 event and checks its id', () => {
    const ev = parseEvent(event(), E) as PushEvent
    expect(ev).toMatchObject({ kind: 'approval', channel: 'hq.decisions.urgent', priority: 1, state: 'open', target: { type: 'session', sessionId: 'sess-1' }, openDecisions: 1 })
    expect(parseEvent(event(), 'evt_other_id_0000')).toBeNull()
    expect(parseEvent(event({ channel: 'hq.spam' }), E)).toBeNull()
    expect(parseEvent(event({ v: 2 }), E)).toBeNull()
    expect(parseEvent(event({ kind: 'weird', target: { type: 'task', board: 'muchiround', task_id: 't_1' } }), E)).toMatchObject({ kind: 'unknown', target: { type: 'task', board: 'muchiround', taskId: 't_1' } })
  })
  it('parses the connector inbox, seconds to ms, no prompt text', () => {
    const r = parseInbox({
      backend_id: B,
      items: [
        { item_ref: 'event:e1', event_id: 'e1e1e1e1e1', kind: 'approval', tier: 'T1', source: 'session', profile: 'linus', opened_at: 100, target: { type: 'session', session_id: 's' } },
        { item_ref: 'task:b:t', event_id: null, kind: 'needs_input', tier: 'T0', source: 'kanban', profile: 'nick', opened_at: 50, target: { type: 'task', board: 'b', task_id: 't' }, task: { title: 'Pick a name\nmore' } },
        { nope: true }
      ]
    })
    expect(r?.relayBackendId).toBe(B)
    expect(r?.items.map((i) => [i.kind, i.tier, i.at, i.title])).toEqual([
      ['approval', 'T1', 100_000, ''],
      ['needs_input', 'T0', 50_000, 'Pick a name']
    ])
    expect(parseInbox({})).toBeNull()
  })
})

describe('rules (AC-40, AC-43, AC-44)', () => {
  const local = (h: number, m = 0) => new Date(2026, 9, 30, h, m)
  it('quiet hours wrap midnight', () => {
    const q = { on: true, start: 22 * 60, end: 7 * 60, letUrgentThrough: true }
    expect(inQuietHours(q, local(23))).toBe(true)
    expect(inQuietHours(q, local(3))).toBe(true)
    expect(inQuietHours(q, local(7))).toBe(false)
    expect(inQuietHours(q, local(12))).toBe(false)
    expect(inQuietHours({ ...q, on: false }, local(23))).toBe(false)
    expect(inQuietHours({ ...q, start: 9 * 60, end: 17 * 60 }, local(12))).toBe(true)
  })
  it('only urgent and security alert in quiet hours, and only with "Let urgent through"', () => {
    const prefs = { ...defaultPrefs(), quiet: { on: true, start: 22 * 60, end: 7 * 60, letUrgentThrough: true } }
    const at = { prefs, backendId: 'a', now: 0, local: local(23) }
    expect(decide('hq.decisions.urgent', at)).toEqual({ post: true, alert: true })
    expect(decide('hq.security', at)).toEqual({ post: true, alert: true })
    expect(decide('hq.decisions', at)).toEqual({ post: false, reason: 'quiet' })
    const strict = { ...at, prefs: { ...prefs, quiet: { ...prefs.quiet, letUrgentThrough: false } } }
    expect(decide('hq.decisions.urgent', strict)).toEqual({ post: false, reason: 'quiet' })
    expect(decide('hq.security', strict)).toEqual({ post: false, reason: 'quiet' })
  })
  it('switches, mute, silenced and resolved', () => {
    const prefs = defaultPrefs()
    const base = { prefs, backendId: 'a', now: 1000, local: local(12) }
    expect(decide('hq.board', base)).toEqual({ post: false, reason: 'channel_off' })
    prefs.channels['hq.security'] = false
    expect(decide('hq.security', base).post).toBe(true)
    const muted = { ...base, prefs: { ...prefs, mutes: { a: { until: 5000 } } } }
    expect(decide('hq.decisions.urgent', muted)).toEqual({ post: false, reason: 'muted' })
    expect(decide('hq.security', muted).post).toBe(true)
    expect(decide('hq.decisions.urgent', { ...muted, now: 6000 }).post).toBe(true)
    expect(decide('hq.decisions', { ...base, silenced: true })).toEqual({ post: false, reason: 'silenced' })
    expect(decide('hq.decisions', { ...base, resolved: true })).toEqual({ post: false, reason: 'resolved' })
  })
  it('normalises stored prefs; security is always on; enabledChannels feeds the backend', () => {
    const p = normalisePrefs({ channels: { 'hq.security': false, 'hq.turns': false, 'hq.board': 'yes' }, quiet: { on: true, start: 9999 }, mutes: { a: { until: null }, 'b/../x': { until: 1 } } })
    expect(p.channels['hq.security']).toBe(true)
    expect(p.channels['hq.turns']).toBe(false)
    expect(p.channels['hq.board']).toBe(false)
    expect(p.quiet).toEqual({ on: true, start: 22 * 60, end: 7 * 60, letUrgentThrough: true })
    expect(Object.keys(p.mutes)).toEqual(['a'])
    expect(enabledChannels(p)).toEqual(['hq.decisions.urgent', 'hq.decisions', 'hq.alerts', 'hq.briefs', 'hq.security'])
    expect(normalisePrefs(null)).toEqual(defaultPrefs())
  })
  it('mute ends', () => {
    const now = new Date(2026, 9, 30, 23, 30).getTime()
    expect(muteUntil('1h', now)).toBe(now + 3600_000)
    expect(muteUntil('8h', now)).toBe(now + 8 * 3600_000)
    expect(new Date(muteUntil('morning', now) as number)).toEqual(new Date(2026, 9, 31, 8, 0))
    expect(new Date(muteUntil('morning', new Date(2026, 9, 30, 6, 0).getTime()) as number)).toEqual(new Date(2026, 9, 30, 8, 0))
    expect(muteUntil('off', now)).toBeNull()
  })
  it('collapses within 60 s (AC-42)', () => {
    let book = {}
    let r = collapse(book, 'a|x', 0)
    expect(r.count).toBe(1)
    book = r.book
    r = collapse(book, 'a|x', 59_000)
    expect(r.count).toBe(2)
    r = collapse(r.book, 'a|x', 200_000)
    expect(r.count).toBe(1)
  })
})

describe('text is built locally, without content (SR-15, AC-39a)', () => {
  it('says the kind and the nickname only', () => {
    const ev = parseEvent(event(), E) as PushEvent
    expect(renderEvent(ev, 'agentbox')).toEqual({ channel: 'hq.decisions.urgent', title: 'Approval waiting · agentbox', body: 'Open HQ to review.' })
    expect(renderEvent({ ...ev, openDecisions: 3 }, 'agentbox').title).toBe('3 decisions waiting · agentbox')
    expect(renderEvent({ ...ev, kind: 'device_paired', channel: 'hq.security' }, 'agentbox').title).toBe('New device paired · agentbox')
    expect(renderEvent({ ...ev, rolledUp: 4 }, 'agentbox').body).toMatch(/4 more arrived quietly/)
    expect(renderFallback(0, 'agentbox')).toEqual({ channel: 'hq.decisions', title: 'Something needs you · agentbox', body: 'Open HQ to see what it is.' })
    expect(safeNickname('a\nb\u2028c')).toBe('a b c')
    expect(safeNickname('')).toBe('your backend')
  })
})

describe('handleHint', () => {
  function setup(opts: { event?: () => Promise<unknown>; records?: BackendRecord[] } = {}) {
    const kv = new MemKV()
    const book = new PushBook(kv)
    const posted: LocalNotification[] = []
    const badges: number[] = []
    const calls: string[] = []
    const records = opts.records ?? [record('a'), record('c')]
    const api = (r: BackendRecord): EventApi => ({
      event: async (e) => {
        calls.push(`${r.id}:${e}`)
        return opts.event ? opts.event() : event()
      },
      pushRegister: async () => ({}),
      pushUnregister: async () => ({})
    })
    const deps = {
      book,
      backends: async () => records,
      api,
      nickname: (r: BackendRecord) => (r.id === 'a' ? 'agentbox' : 'other'),
      prefs: async () => defaultPrefs(),
      present: async (n: LocalNotification) => {
        posted.push(n)
      },
      setBadge: async (n: number) => {
        badges.push(n)
      },
      now: () => new Date(2026, 9, 30, 12).getTime(),
      timeoutMs: 50
    }
    return { book, posted, badges, calls, deps }
  }
  const hint = { v: '1', b: B, e: E, p: '1' }

  it('fetches the event, posts local text on its channel, sets the badge', async () => {
    const t = setup()
    await t.book.setBackend('a', { relayId: B, open: 0 })
    await t.book.setBackend('c', { open: 2 })
    expect(await handleHint(hint, t.deps)).toBe('posted')
    expect(t.calls).toEqual([`a:${E}`])
    expect(t.posted).toEqual([
      { channel: 'hq.decisions.urgent', title: 'Approval waiting · agentbox', body: 'Open HQ to review.', identifier: notificationId('a', 'hq.decisions.urgent'), group: 'hq.a', data: { hq: 'event', backend: 'a', event: E } }
    ])
    expect(t.badges).toEqual([3])
    expect(await handleHint(hint, t.deps)).toBe('duplicate')
  })

  it('generic fallback by p when the fetch fails or times out', async () => {
    const t = setup({ event: () => new Promise(() => undefined) })
    await t.book.setBackend('a', { relayId: B })
    expect(await handleHint({ ...hint, p: '0' }, t.deps)).toBe('posted_fallback')
    expect(t.posted[0]).toMatchObject({ channel: 'hq.decisions', title: 'Something needs you · agentbox' })
  })

  it('posts nothing for a gone or resolved event', async () => {
    const gone = setup({ event: async () => Promise.reject(new BackendHttpError(404, 'event_gone')) })
    await gone.book.setBackend('a', { relayId: B })
    expect(await handleHint(hint, gone.deps)).toBe('gone')
    const done = setup({ event: async () => event({ state: 'resolved', open_decisions: 0 }) })
    await done.book.setBackend('a', { relayId: B })
    expect(await handleHint(hint, done.deps)).toBe('resolved')
    expect(done.posted).toEqual([])
    expect(done.badges).toEqual([0])
  })

  it('learns an unmapped relay id only from the backend that owns the event', async () => {
    const t = setup({ event: async () => event() })
    // 'c' answers with someone else's relay id: not trusted; 'a' answers with B.
    t.deps.api = (r: BackendRecord) => ({
      event: async () => (r.id === 'a' ? event() : event({ backend_id: B2 })),
      pushRegister: async () => ({}),
      pushUnregister: async () => ({})
    })
    t.deps.backends = async () => [record('c'), record('a')]
    expect(await handleHint(hint, t.deps)).toBe('posted')
    expect(await t.book.backendFor(B)).toBe('a')
  })

  it('A6.1 regression: the real Android task payload is posted (approval, p=1)', async () => {
    const t = setup()
    await t.book.setBackend('a', { relayId: B })
    expect(await handleHint(androidRemoteMessage(hint), t.deps)).toBe('posted')
    expect(t.posted[0]).toMatchObject({ channel: 'hq.decisions.urgent', title: 'Approval waiting · agentbox' })
  })

  it('A6.1: `hermes hq push test` (kind test, p=0) posts on the enabled hq.alerts channel with default prefs', async () => {
    const t = setup({ event: async () => event({ kind: 'test', channel: 'hq.alerts', priority: 0, state: 'info', open_decisions: null }) })
    await t.book.setBackend('a', { relayId: B })
    const trace: HandleTrace = {}
    expect(await handleHint(androidRemoteMessage({ ...hint, p: '0' }), { ...t.deps, trace })).toBe('posted')
    expect(t.posted[0]).toMatchObject({ channel: 'hq.alerts', title: 'Test notification · agentbox' })
    expect(trace.fetch).toBe('ok')
    expect(defaultPrefs().channels['hq.alerts']).toBe(true)
    expect(defaultPrefs().quiet.on).toBe(false)
  })

  it('A6.1: a fresh event in the collapse window still posts (it updates the same notification)', async () => {
    const t = setup({ event: async () => event({ event_id: 'evt_first_0000001', kind: 'test', channel: 'hq.alerts', priority: 0, state: 'info' }) })
    await t.book.setBackend('a', { relayId: B })
    expect(await handleHint({ ...hint, e: 'evt_first_0000001' }, t.deps)).toBe('posted')
    t.deps.api = () => ({ event: async () => event({ event_id: 'evt_second_000002', kind: 'test', channel: 'hq.alerts', state: 'info' }), pushRegister: async () => ({}), pushUnregister: async () => ({}) })
    expect(await handleHint({ ...hint, e: 'evt_second_000002' }, t.deps)).toBe('posted')
    expect(t.posted).toHaveLength(2)
    expect(t.posted[1].title).toBe('2 updates · agentbox')
  })

  it('A6.1 (AC-39a): every fetch failure still shows the generic notification, and the trace says why', async () => {
    const cases: [() => Promise<unknown>, string][] = [
      [() => new Promise(() => undefined), 'timeout'],
      [async () => Promise.reject(new TypeError('Network request failed')), 'TypeError'],
      [async () => Promise.reject(new BackendHttpError(401, 'bad_token')), '401'],
      [async () => Promise.reject(new BackendHttpError(502, '')), '502'],
      [async () => ({ v: 1, event_id: 'someone-else' }), 'bad_reply']
    ]
    for (const [fail, why] of cases) {
      const t = setup({ event: fail })
      await t.book.setBackend('a', { relayId: B })
      const trace: HandleTrace = {}
      expect(await handleHint(androidRemoteMessage({ ...hint, p: '0' }), { ...t.deps, trace })).toBe('posted_fallback')
      expect(t.posted[0]).toMatchObject({ channel: 'hq.decisions', title: 'Something needs you · agentbox' })
      expect(trace.fetch).toBe(why)
    }
    expect(fetchResult('weird')).toBe('error')
  })

  it('ignores unknown backends, revoked ones and non-HQ payloads', async () => {
    const t = setup({ records: [record('a', { status: 'revoked' })], event: async () => Promise.reject(new Error('x')) })
    await t.book.setBackend('a', { relayId: B })
    expect(await handleHint(hint, t.deps)).toBe('unknown_backend')
    expect(await handleHint({ title: 'hi' }, t.deps)).toBe('not_ours')
    expect(t.posted).toEqual([])
  })
})

describe('syncRegistration', () => {
  const now = 1_000_000_000
  function api(reply: () => Promise<unknown>) {
    const bodies: unknown[] = []
    const a: EventApi = {
      event: async () => null,
      pushRegister: async (body) => {
        bodies.push(body)
        return reply()
      },
      pushUnregister: async () => ({})
    }
    return { a, bodies }
  }
  it('registers {provider:"fcm", token, channels}, stores the relay id, then skips while fresh', async () => {
    const book = new PushBook(new MemKV())
    const { a, bodies } = api(async () => ({ backend_id: B, relay_enrolled: true }))
    const base = { record: record('a'), token: FAKE_FCM_TOKEN, provider: 'fcm' as const, channels: enabledChannels(defaultPrefs()), book, api: a, now }
    expect(await syncRegistration(base)).toBe('registered')
    expect(bodies).toEqual([{ token: FAKE_FCM_TOKEN, platform: 'fcm', channels: base.channels }])
    expect(await book.backendFor(B)).toBe('a')
    const stored = JSON.stringify([...(book as unknown as { kv: MemKV }).kv.data.values()])
    expect(stored).not.toContain(FAKE_FCM_TOKEN.slice(0, 14))
    expect(await syncRegistration({ ...base, now: now + 1000 })).toBe('registered')
    expect(bodies.length).toBe(1)
    await syncRegistration({ ...base, now: now + 2000, channels: ['hq.security'] })
    expect(bodies.length).toBe(2)
    expect(registrationSig('t', 'fcm', ['b', 'a'])).toBe(registrationSig('t', 'fcm', ['a', 'b']))
  })
  it('records why it failed and backs off', async () => {
    const book = new PushBook(new MemKV())
    const { a, bodies } = api(async () => Promise.reject(new BackendHttpError(404, '')))
    const base = { record: record('a'), token: FAKE_FCM_TOKEN, provider: 'fcm' as const, channels: ['hq.security' as const], book, api: a, now }
    expect(await syncRegistration(base)).toBe('unavailable')
    expect(await syncRegistration({ ...base, now: now + 60_000 })).toBe('unavailable')
    expect(bodies.length).toBe(1)
    expect(await syncRegistration({ ...base, now: now + 16 * 60_000 })).toBe('unavailable')
    expect(bodies.length).toBe(2)
    const pending = api(async () => ({ backend_id: null, relay_enrolled: false }))
    expect(await syncRegistration({ ...base, api: pending.a, force: true })).toBe('relay_pending')
  })
})

describe('PushBook / PrefsStore', () => {
  it('wipes one backend only and keeps relay ids unique', async () => {
    const book = new PushBook(new MemKV())
    await book.setBackend('a', { relayId: B, open: 2 })
    await book.setBackend('c', { relayId: B2, open: 1 })
    await book.update((s) => {
      s.collapse = { 'a|hq.decisions': { at: 1, count: 1 }, 'c|hq.decisions': { at: 1, count: 1 } }
    })
    expect(await book.badge(['a', 'c'])).toBe(3)
    await book.wipe('a')
    const s = await book.read()
    expect(Object.keys(s.backends)).toEqual(['c'])
    expect(Object.keys(s.collapse)).toEqual(['c|hq.decisions'])
    await book.setBackend('d', { relayId: B2 })
    expect(await book.backendFor(B2)).toBe('d')
  })
  it('concurrent updates do not lose writes', async () => {
    const book = new PushBook(new MemKV())
    await Promise.all(Array.from({ length: 20 }, (_, i) => book.markSeen(`e${i}`)))
    expect((await book.read()).seen.length).toBe(20)
  })
  it('prefs round-trip and wipe a mute', async () => {
    const store = new PrefsStore(new MemKV())
    const p = await store.load()
    await store.save({ ...p, mutes: { a: { until: null } } })
    await store.setChannel('hq.turns', false)
    await store.wipeBackend('a')
    const q = await new PrefsStore((store as unknown as { kv: MemKV }).kv).load()
    expect(q.mutes).toEqual({})
    expect(q.channels['hq.turns']).toBe(false)
  })
})

describe('links (AC-41, AC-81)', () => {
  it('maps only the HQ push-tap App Link on the configured host', () => {
    expect(appLinkRoute(`https://hq.ourhost.example/app/e/${B}/${E}`, 'hq.ourhost.example')).toBe(eventPath(B, E))
    expect(appLinkRoute(`https://hq.ourhost.example/app/e/${B}/${E}`, undefined)).toBeNull()
    expect(appLinkRoute(`https://evil.example/app/e/${B}/${E}`, 'hq.ourhost.example')).toBeNull()
    expect(appLinkRoute(`http://hq.ourhost.example/app/e/${B}/${E}`, 'hq.ourhost.example')).toBeNull()
    expect(appLinkRoute(`https://hq.ourhost.example/app/e/${B}/${E}?x=1`, 'hq.ourhost.example')).toBeNull()
    expect(appLinkRoute(`https://hq.ourhost.example/app/e/${B}/${E}/more`, 'hq.ourhost.example')).toBeNull()
    expect(appLinkRoute(`https://hq.ourhost.example/pair/scan`, 'hq.ourhost.example')).toBeNull()
    expect(appLinkRoute('hq-pair:abc', 'hq.ourhost.example')).toBeNull()
  })
  it('plans the tap target', () => {
    const ev = parseEvent(event(), E) as PushEvent
    expect(planTap(null).kind).toBe('gone')
    expect(planTap({ ...ev, state: 'resolved' })).toEqual({ kind: 'inbox', message: 'That was already answered.' })
    expect(planTap(ev)).toEqual({ kind: 'session', sessionId: 'sess-1' })
    expect(planTap({ ...ev, target: { type: 'task', board: '', taskId: 't1' } })).toEqual({ kind: 'card', board: 'default', task: 't1' })
    expect(planTap({ ...ev, state: 'info', target: { type: 'device', deviceId: 'd' } })).toEqual({ kind: 'devices' })
  })
})
