/**
 * A6.1: pushes reached FCM but never showed on Kuda's phone. These run the app's own push
 * wiring (src/push/runtime.ts, src/platform/push.ts, src/push/background.ts) on "Android" with
 * a paired backend (soft keys) and a scripted backend fetch, feeding it the exact object
 * expo-notifications 58 hands JS, and check what reaches the notification APIs and the
 * diagnostics ring.
 */
import { aliasFor } from '../pairing/key-api'
import { createSoftDeviceKey, type SoftDeviceKey } from '../testing/soft-device-key'

const mockKeys: { current: SoftDeviceKey } = { current: createSoftDeviceKey() }

jest.mock('../platform/index', () => ({ ...jest.requireActual('../platform/index'), platformName: 'android' }))
jest.mock('../platform/device-key', () => {
  const actual = jest.requireActual('../pairing/key-api')
  const proxy = new Proxy({}, { get: (_t, prop: string) => (mockKeys.current as unknown as Record<string, unknown>)[prop] })
  return { ...actual, hardwareDeviceKey: proxy }
})
jest.mock('expo-secure-store', () => {
  const mem = new Map<string, string>()
  return {
    __mem: mem,
    getItemAsync: async (k: string) => mem.get(k) ?? null,
    setItemAsync: async (k: string, v: string) => void mem.set(k, v),
    deleteItemAsync: async (k: string) => void mem.delete(k)
  }
})
jest.mock('expo-constants', () => ({ __esModule: true, default: { expoConfig: { extra: { push: { fcm: true } }, android: { package: 'com.example.hq.preview' } } } }))

// eslint-disable-next-line @typescript-eslint/no-require-imports
const secureMem = (): Map<string, string> => require('expo-secure-store').__mem

const B = 'AbCdEfGhIjKlMnOpQrStUv'
const E = 'evt_0123456789abcdef'
const ORIGIN = 'https://hq-dev.ourhost.example'

function remoteMessage(map: Record<string, string>) {
  return { collapseKey: 'com.example.hq.preview', data: { ...map, dataString: null }, from: '1', messageId: '0:1', messageType: null, notification: null, originalPriority: 1, priority: 1, sentTime: 1, to: null, ttl: 60 }
}

function reply(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, headers: { get: () => null }, text: async () => JSON.stringify(body) }
}

function eventBody(over: Record<string, unknown> = {}) {
  return { v: 1, event_id: E, backend_id: B, kind: 'test', channel: 'hq.alerts', tier: 'T0', priority: 0, created_at: 1, profile: '', target: { type: 'none' }, state: 'info', resolution: null, silenced: false, rolled_up: 0, open_decisions: null, ...over }
}

type Runtime = typeof import('./runtime')
type Diag = typeof import('../diagnostics')

let fetchMock: jest.Mock
let runtime: Runtime
let diag: Diag
// Fresh after every jest.resetModules(), the same instances runtime.ts sees.
let Notifications: jest.Mocked<typeof import('expo-notifications')>
let TaskManager: jest.Mocked<typeof import('expo-task-manager')>

async function pairBackend(): Promise<string> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { backendStore } = require('../backends') as typeof import('../backends')
  const keys = mockKeys.current
  const id = keys.randomBytes(12)
  await keys.generateKey(aliasFor('transport', id), 'transport')
  await backendStore.put({ id, origin: ORIGIN, deviceId: 'd_self', label: 'Kuda S26', name: 'agentbox', profile: '', status: 'active', pairedAt: 1, fingerprint: 'aaaa', securityLevel: 'strongbox', approvalKey: false, displayName: 'agentbox' })
  await runtime.pushBook.setBackend(id, { relayId: B, state: 'registered' })
  return id
}

beforeEach(() => {
  jest.resetModules()
  secureMem().clear()
  mockKeys.current = createSoftDeviceKey()
  fetchMock = jest.fn(async () => reply(200, eventBody()))
  globalThis.fetch = fetchMock as unknown as typeof fetch
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  Notifications = require('expo-notifications')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  TaskManager = require('expo-task-manager')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  runtime = require('./runtime')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  diag = require('../diagnostics')
})

describe('A6.1 push display on Android', () => {
  it('the background task path posts `hermes hq push test` (p=0) and leaves a receipt', async () => {
    await pairBackend()
    expect(await runtime.handlePushPayload(remoteMessage({ v: '1', b: B, e: E, p: '0' }), 'task')).toBe('posted')
    // The fetch went to the allowlisted route, GET, device-authenticated.
    expect(fetchMock).toHaveBeenCalledWith(`${ORIGIN}/api/plugins/hq/events/${E}`, expect.objectContaining({ method: 'GET', headers: expect.objectContaining({ Authorization: expect.stringMatching(/^\S+ \S+\.\S+\.\S+$/) }) }))
    const post = jest.mocked(Notifications.scheduleNotificationAsync).mock.calls[0][0]
    expect(post).toMatchObject({ content: { title: 'Test notification · agentbox', data: { hq: 'event', event: E } }, trigger: { channelId: 'hq.alerts' } })
    expect(await diag.pushReceipts.read()).toEqual([{ t: expect.any(Number), w: 'task', e: 'evt_01234567', p: 0, f: 'ok', v: 'posted' }])
  })

  it('A8: a `brief` push in the real RemoteMessage shape (null dataString) posts on hq.briefs', async () => {
    await pairBackend()
    const briefId = 'brf_0123456789abcdefgh'
    fetchMock.mockImplementation(async () => reply(200, eventBody({ kind: 'brief', channel: 'hq.briefs', target: { type: 'brief', brief_id: briefId } })))
    const msg = remoteMessage({ v: '1', b: B, e: E, p: '0' })
    expect(msg.data).toHaveProperty('dataString', null)
    expect(await runtime.handlePushPayload(msg, 'task')).toBe('posted')
    expect(Notifications.setNotificationChannelAsync).toHaveBeenCalledWith('hq.briefs', expect.anything())
    const post = jest.mocked(Notifications.scheduleNotificationAsync).mock.calls[0][0]
    expect(post).toMatchObject({ content: { title: expect.stringContaining('New brief'), data: { hq: 'event', event: E } }, trigger: { channelId: 'hq.briefs' } })
    expect((await diag.pushReceipts.read())[0]).toMatchObject({ w: 'task', p: 0, f: 'ok', v: 'posted' })
  })

  it('creates the channels before the first post of a headless run (no startPush)', async () => {
    await pairBackend()
    const order: string[] = []
    jest.mocked(Notifications.setNotificationChannelAsync).mockImplementation(async (id: string) => {
      order.push(`channel:${id}`)
      return null
    })
    jest.mocked(Notifications.scheduleNotificationAsync).mockImplementation(async () => {
      order.push('post')
      return 'id'
    })
    await runtime.handlePushPayload(remoteMessage({ v: '1', b: B, e: E, p: '0' }), 'task')
    expect(order.indexOf('channel:hq.alerts')).toBeGreaterThanOrEqual(0)
    expect(order.indexOf('channel:hq.alerts')).toBeLessThan(order.indexOf('post'))
    expect(order.filter((x) => x === 'channel:hq.decisions.urgent')).toHaveLength(1)
    // A second push in the same runtime doesn't recreate them.
    fetchMock.mockImplementation(async () => reply(200, eventBody({ event_id: 'evt_second_000002' })))
    await runtime.handlePushPayload(remoteMessage({ v: '1', b: B, e: 'evt_second_000002', p: '0' }), 'task')
    expect(order.filter((x) => x === 'channel:hq.decisions.urgent')).toHaveLength(1)
  })

  it('a fetch that fails still shows the generic notification (AC-39a) and the receipt says why', async () => {
    await pairBackend()
    fetchMock.mockImplementation(async () => Promise.reject(new TypeError('Network request failed')))
    expect(await runtime.handlePushPayload(remoteMessage({ v: '1', b: B, e: E, p: '1' }), 'task')).toBe('posted_fallback')
    expect(jest.mocked(Notifications.scheduleNotificationAsync).mock.calls[0][0]).toMatchObject({ content: { title: 'Something needs you · agentbox' }, trigger: { channelId: 'hq.decisions.urgent' } })
    expect((await diag.pushReceipts.read())[0]).toMatchObject({ f: 'TypeError', v: 'posted_fallback', p: 1 })
  })

  it('a refused payload leaves its key names (never values) in the receipt', async () => {
    await pairBackend()
    expect(await runtime.handlePushPayload({ data: { v: '1', b: B, e: E, p: '1', title: 'Approve rm -rf' } }, 'task')).toBe('not_ours')
    const [r] = await diag.pushReceipts.read()
    expect(r).toMatchObject({ v: 'not_ours', k: 'b,e,p,title,v' })
    expect(JSON.stringify(r)).not.toMatch(/rm -rf/)
    expect(Notifications.scheduleNotificationAsync).not.toHaveBeenCalled()
  })

  it('foreground gap: a data message while HQ is open runs the pipeline once; the task copy is a duplicate', async () => {
    await pairBackend()
    let received: ((n: unknown) => void) | null = null
    jest.mocked(Notifications.addNotificationReceivedListener).mockImplementation((fn) => {
      received = fn as (n: unknown) => void
      return { remove: jest.fn() }
    })
    const stop = runtime.startPush(() => undefined)
    expect(received).not.toBeNull()
    const msg = remoteMessage({ v: '1', b: B, e: E, p: '0' })
    // What the received listener gets for a data-only FCM message: no title, the message on the trigger.
    received!({ date: 1, request: { identifier: '0:1', content: { title: null, body: null, data: {} }, trigger: { type: 'push', remoteMessage: msg } } })
    // On Android the task runs for the same message too.
    await runtime.handlePushPayload(msg, 'task')
    for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r))
    expect(Notifications.scheduleNotificationAsync).toHaveBeenCalledTimes(1)
    const receipts = await diag.pushReceipts.read()
    expect(receipts.map((r) => r.v).sort()).toEqual(['duplicate', 'posted'])
    expect(receipts.map((r) => r.w).sort()).toEqual(['fg', 'task'])
    stop()
  })

  it('our own local notifications are not fed back into the pipeline', async () => {
    let received: ((n: unknown) => void) | null = null
    jest.mocked(Notifications.addNotificationReceivedListener).mockImplementation((fn) => {
      received = fn as (n: unknown) => void
      return { remove: jest.fn() }
    })
    const stop = runtime.startPush(() => undefined)
    received!({ date: 1, request: { identifier: 'hq.a.hq.alerts', content: { title: 'Test notification · agentbox', body: 'x', data: { hq: 'event', backend: 'a', event: E } }, trigger: { channelId: 'hq.alerts' } } })
    await new Promise((r) => setImmediate(r))
    expect(await diag.pushReceipts.read()).toEqual([])
    stop()
  })

  it('"Show a local test notification" posts on the approvals channel and records it', async () => {
    expect(await runtime.showLocalTest()).toBe('posted')
    expect(jest.mocked(Notifications.scheduleNotificationAsync).mock.calls[0][0]).toMatchObject({ content: { data: { hq: 'test' } }, trigger: { channelId: 'hq.decisions.urgent' } })
    expect((await diag.pushReceipts.read())[0]).toMatchObject({ w: 'local', v: 'posted' })
    jest.mocked(Notifications.scheduleNotificationAsync).mockImplementationOnce(async () => Promise.reject(new TypeError('boom')))
    expect(await runtime.showLocalTest()).toBe('failed')
    expect((await diag.pushReceipts.read())[1]).toMatchObject({ w: 'local', v: 'failed', x: 'TypeError' })
  })

  it('the foreground handler shows our event and test notifications, nothing else', async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { ours, remotePayload } = require('../platform/push') as typeof import('../platform/push')
    const n = (data: unknown, title: string | null = 't', trigger: unknown = null) => ({ date: 1, request: { identifier: 'x', content: { title, body: null, data }, trigger } }) as never
    expect(ours(n({ hq: 'event' }))).toBe(true)
    expect(ours(n({ hq: 'test' }))).toBe(true)
    expect(ours(n({ v: '1' }))).toBe(false)
    expect(ours(n({ hq: 'event' }, null))).toBe(false)
    expect(remotePayload(n({}, null, { type: 'push', remoteMessage: { data: { v: '1' } } }))).toEqual({ data: { v: '1' } })
    expect(remotePayload(n({}, null, { channelId: 'x' }))).toBeNull()
  })

  it('the task is defined and registered at module scope (headless start needs no screen)', () => {
    jest.mocked(TaskManager.defineTask).mockClear()
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('./background')
    })
    expect(TaskManager.defineTask).toHaveBeenCalledWith('hq-push-hint', expect.any(Function))
    expect(Notifications.registerTaskAsync).toHaveBeenCalledWith('hq-push-hint')
  })

  it('the task hands the whole Android payload to the pipeline', async () => {
    await pairBackend()
    jest.mocked(TaskManager.defineTask).mockClear()
    let task: ((body: { data: unknown }) => Promise<unknown>) | null = null
    jest.mocked(TaskManager.defineTask).mockImplementation(((_name: string, fn: (body: { data: unknown }) => Promise<unknown>) => {
      task = fn
    }) as never)
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('./background')
    expect(task).not.toBeNull()
    await task!({ data: remoteMessage({ v: '1', b: B, e: E, p: '0' }) })
    expect(Notifications.scheduleNotificationAsync).toHaveBeenCalledTimes(1)
    expect((await diag.pushReceipts.read())[0]).toMatchObject({ w: 'task', v: 'posted' })
  })

  it('remembers a short hash of the FCM token and when it was first seen, never the token', async () => {
    jest.mocked(Notifications.getPermissionsAsync).mockResolvedValueOnce({ granted: true, status: 'granted', canAskAgain: true } as never)
    await runtime.syncRegistrations(true)
    const book = await runtime.pushBook.read()
    expect(book.token).toEqual({ hash: runtime.tokenHash('fcm-test-token-0123456789abcdef'), since: expect.any(Number) })
    expect(book.token?.hash).toHaveLength(8)
    expect([...secureMem().values()].join('')).not.toContain('fcm-test-token')
  })
})
