import { APP_LOCK_KEY, LOCK_AFTER_MS, createAppLock } from './app-lock'

function fakeScreen() {
  const events: string[] = []
  let holds = 0
  return {
    events,
    holds: () => holds,
    acquire: () => {
      holds += 1
      events.push('acquire')
      return {
        ready: Promise.resolve(),
        release: () => {
          holds -= 1
          events.push('release')
        }
      }
    }
  }
}

function setup(stored: string | null, confirmOk = true, screen?: ReturnType<typeof fakeScreen>) {
  const map = new Map<string, string>()
  if (stored !== null) map.set(APP_LOCK_KEY, stored)
  let t = 0
  const confirm = jest.fn(async () => {
    if (!confirmOk) throw Object.assign(new Error('biometric_cancelled'), { code: 'biometric_cancelled' })
  })
  const lock = createAppLock({
    store: { getItemAsync: async (k) => map.get(k) ?? null, setItemAsync: async (k, v) => void map.set(k, v), deleteItemAsync: async (k) => void map.delete(k) },
    confirm,
    now: () => t,
    screen
  })
  return { lock, map, confirm, advance: (ms: number) => (t += ms) }
}

describe('app lock (AC-56)', () => {
  it('is off by default and never locks', async () => {
    const { lock, advance } = setup(null)
    await lock.load()
    expect(lock.state()).toEqual({ loaded: true, enabled: false, locked: false, hidden: false })
    lock.onAppState('background')
    advance(10 * LOCK_AFTER_MS)
    lock.onAppState('active')
    expect(lock.state().locked).toBe(false)
  })

  it('turning it on needs the fingerprint; a cancelled prompt changes nothing', async () => {
    const no = setup(null, false)
    await no.lock.load()
    await expect(no.lock.setEnabled(true)).rejects.toThrow('biometric_cancelled')
    expect(no.lock.state().enabled).toBe(false)
    expect(no.map.has(APP_LOCK_KEY)).toBe(false)

    const yes = setup(null)
    await yes.lock.load()
    await yes.lock.setEnabled(true)
    expect(yes.confirm).toHaveBeenCalledTimes(1)
    expect(yes.map.get(APP_LOCK_KEY)).toBe('1')
    expect(yes.lock.state()).toMatchObject({ enabled: true, locked: false })
  })

  it('locks on cold start and after 60 s away, not after a short switch', async () => {
    const { lock, advance } = setup('1')
    await lock.load()
    expect(lock.state().locked).toBe(true)
    await lock.unlock()
    expect(lock.state().locked).toBe(false)
    lock.onAppState('inactive')
    lock.onAppState('background')
    advance(LOCK_AFTER_MS - 1)
    lock.onAppState('active')
    expect(lock.state().locked).toBe(false)
    lock.onAppState('background')
    advance(LOCK_AFTER_MS)
    lock.onAppState('active')
    expect(lock.state().locked).toBe(true)
  })

  it('stays locked when the unlock prompt is cancelled', async () => {
    const { lock } = setup('1', false)
    await lock.load()
    await expect(lock.unlock()).rejects.toThrow()
    expect(lock.state().locked).toBe(true)
  })

  it('N-1: going to the background with the lock on covers at once (blank), even before 60 s', async () => {
    const { lock, advance } = setup('1')
    await lock.load()
    await lock.unlock()
    lock.onAppState('background')
    expect(lock.state()).toMatchObject({ locked: false, hidden: true })
    advance(1000)
    lock.onAppState('active')
    expect(lock.state()).toMatchObject({ locked: false, hidden: false })
    // iOS app switcher: inactive covers too.
    lock.onAppState('inactive')
    expect(lock.state().hidden).toBe(true)
    lock.onAppState('active')
    expect(lock.state().hidden).toBe(false)
  })

  it('N-1: with the lock off, the background shows no cover', async () => {
    const { lock } = setup(null)
    await lock.load()
    lock.onAppState('background')
    expect(lock.state().hidden).toBe(false)
  })

  it('N-1: holds FLAG_SECURE while locked or in the background, released once back and unlocked', async () => {
    const screen = fakeScreen()
    const { lock, advance } = setup('1', true, screen)
    await lock.load()
    expect(screen.holds()).toBe(1)
    await lock.unlock()
    expect(screen.holds()).toBe(0)
    lock.onAppState('background')
    expect(screen.holds()).toBe(1)
    advance(LOCK_AFTER_MS)
    lock.onAppState('active')
    // Back, but locked now: still held.
    expect(lock.state()).toMatchObject({ locked: true, hidden: false })
    expect(screen.holds()).toBe(1)
    await lock.unlock()
    expect(screen.holds()).toBe(0)
    expect(screen.events).toEqual(['acquire', 'release', 'acquire', 'release'])
  })

  it('N-1: the lock off never takes a hold (Allow screenshots keeps working)', async () => {
    const screen = fakeScreen()
    const { lock } = setup(null, true, screen)
    await lock.load()
    lock.onAppState('background')
    lock.onAppState('active')
    expect(screen.events).toEqual([])
  })
})
