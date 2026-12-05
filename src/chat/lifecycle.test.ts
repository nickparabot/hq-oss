/**
 * R-BG-1: leaving HQ keeps the sockets for the grace; coming back inside it is no pause at all.
 */
import { BackgroundGrace, type AppStatus } from './lifecycle'
import { SocketPool, type PoolEntry } from './pool'
import { createBackgroundGraceSetting, DEFAULT_GRACE_MS, GRACE_CHOICES, graceLabel } from '../settings/background-grace'

function setup(graceMs: number, initial: AppStatus = 'active') {
  const calls: string[] = []
  const g = new BackgroundGrace(
    {
      graceMs: () => graceMs,
      suspend: () => calls.push('suspend'),
      resume: () => calls.push('resume')
    },
    initial
  )
  return { g, calls }
}

beforeEach(() => jest.useFakeTimers())
afterEach(() => jest.useRealTimers())

describe('BackgroundGrace (R-BG-1)', () => {
  it('camera / picker / share / biometric: active → background → active within 5 s never pauses', () => {
    const { g, calls } = setup(DEFAULT_GRACE_MS)
    g.change('background')
    expect(g.inGrace).toBe(true)
    jest.advanceTimersByTime(5_000)
    g.change('active')
    jest.advanceTimersByTime(10 * 60_000)
    // Only the cheap probe on return; never a suspend.
    expect(calls).toEqual(['resume'])
    expect(g.inGrace).toBe(false)
  })

  it('iOS inactive (control centre, Face ID sheet) is covered the same way', () => {
    const { g, calls } = setup(60_000)
    g.change('inactive')
    jest.advanceTimersByTime(3_000)
    g.change('active')
    expect(calls).toEqual(['resume'])
  })

  it('background 30 s with the 2 minute default: same connection', () => {
    const { g, calls } = setup(DEFAULT_GRACE_MS)
    g.change('background')
    jest.advanceTimersByTime(30_000)
    expect(calls).toEqual([])
    g.change('active')
    expect(calls).toEqual(['resume'])
  })

  it('background past the grace closes the sockets; coming back resumes', () => {
    const { g, calls } = setup(DEFAULT_GRACE_MS)
    g.change('background')
    jest.advanceTimersByTime(DEFAULT_GRACE_MS - 1)
    expect(calls).toEqual([])
    jest.advanceTimersByTime(1)
    expect(calls).toEqual(['suspend'])
    jest.advanceTimersByTime(60_000)
    g.change('active')
    expect(calls).toEqual(['suspend', 'resume'])
  })

  it('Off closes at once, like before R-BG-1', () => {
    const { g, calls } = setup(0)
    g.change('background')
    expect(calls).toEqual(['suspend'])
    g.change('active')
    expect(calls).toEqual(['suspend', 'resume'])
  })

  it('repeated non-active states do not stack timers or restart the grace', () => {
    const { g, calls } = setup(60_000)
    g.change('inactive')
    jest.advanceTimersByTime(40_000)
    g.change('background')
    jest.advanceTimersByTime(20_000)
    expect(calls).toEqual(['suspend'])
    jest.advanceTimersByTime(10 * 60_000)
    expect(calls).toEqual(['suspend'])
  })

  it('reads the setting when the app leaves, so a change applies next time', () => {
    let grace = 60_000
    const calls: string[] = []
    const g = new BackgroundGrace({ graceMs: () => grace, suspend: () => calls.push('suspend'), resume: () => calls.push('resume') }, 'active')
    g.change('background')
    grace = 300_000
    jest.advanceTimersByTime(60_000)
    expect(calls).toEqual(['suspend'])
    g.change('active')
    g.change('background')
    jest.advanceTimersByTime(299_999)
    expect(calls).toEqual(['suspend', 'resume'])
    jest.advanceTimersByTime(1)
    expect(calls).toEqual(['suspend', 'resume', 'suspend'])
  })

  it('the draining second socket follows the same grace (pool.dropSecond)', () => {
    class E implements PoolEntry {
      running = true
      disposed = false
      constructor(readonly backendId: string) {}
      streaming = () => this.running
      watch = () => () => undefined
      dispose = () => {
        this.disposed = true
      }
    }
    const pool = new SocketPool<E>()
    const a = pool.acquire('a', () => new E('a'))
    pool.acquire('b', () => new E('b'))
    expect(pool.second()).toBe(a)
    const g = new BackgroundGrace({ graceMs: () => 60_000, suspend: () => pool.dropSecond(), resume: () => undefined }, 'active')
    g.change('background')
    jest.advanceTimersByTime(5_000)
    g.change('active')
    expect(a.disposed).toBe(false)
    g.change('background')
    jest.advanceTimersByTime(60_000)
    expect(a.disposed).toBe(true)
    expect(pool.second()).toBeNull()
  })
})

describe('Stay connected after leaving HQ (setting)', () => {
  function memStore(initial: Record<string, string> = {}) {
    const m = new Map(Object.entries(initial))
    return {
      m,
      getItemAsync: async (k: string) => m.get(k) ?? null,
      setItemAsync: async (k: string, v: string) => void m.set(k, v),
      deleteItemAsync: async (k: string) => void m.delete(k)
    }
  }

  it('offers Off / 1 / 2 / 5 minutes and defaults to 2 minutes', async () => {
    expect(GRACE_CHOICES.map((c) => c.label)).toEqual(['Off', '1 minute', '2 minutes', '5 minutes'])
    const s = createBackgroundGraceSetting(memStore())
    expect(s.value).toBe(120_000)
    expect(await s.load()).toBe(120_000)
    expect(graceLabel(s.value)).toBe('2 minutes')
  })

  it('is stored on the device and survives a reload', async () => {
    const store = memStore()
    const s = createBackgroundGraceSetting(store)
    await s.set(0)
    expect(createBackgroundGraceSetting(store).value).toBe(120_000) // not loaded yet
    expect(await createBackgroundGraceSetting(store).load()).toBe(0)
    await s.set(300_000)
    expect(await createBackgroundGraceSetting(store).load()).toBe(300_000)
  })

  it('refuses values that are not a choice, and reads junk as the default', async () => {
    const s = createBackgroundGraceSetting(memStore({ 'hq.settings.backgroundGrace.v1': '86400000' }))
    expect(await s.load()).toBe(120_000)
    await expect(s.set(3_600_000)).rejects.toThrow()
    expect(s.value).toBe(120_000)
  })
})
