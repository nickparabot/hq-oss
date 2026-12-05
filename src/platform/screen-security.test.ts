/**
 * @jest-environment node
 *
 * R-SCR-1 screen-security adapter: when FLAG_SECURE may be cleared, ordering, nesting, failures.
 */
import { createScreenSecurity, type ScreenSecurityDriver } from './screen-security'

/** A driver whose calls finish only when the test says so (or at once with auto = true). */
function fakeDriver(auto = true) {
  const calls: boolean[] = []
  const pending: (() => void)[] = []
  let fail = false
  const driver: ScreenSecurityDriver = {
    setSecure: (secure) =>
      new Promise<void>((resolve, reject) => {
        calls.push(secure)
        const done = () => (fail ? reject(Object.assign(new Error('x'), { code: 'no_activity' })) : resolve())
        if (auto) done()
        else pending.push(done)
      })
  }
  return {
    driver,
    calls,
    flush: async () => {
      await new Promise((r) => setImmediate(r))
      while (pending.length) {
        pending.shift()?.()
        await new Promise((r) => setImmediate(r))
      }
    },
    failNext: (v: boolean) => {
      fail = v
    }
  }
}

const tick = () => new Promise((r) => setImmediate(r))

describe('start-up', () => {
  it('starts secure (MainActivity.onCreate) and never clears when the setting is off', async () => {
    const d = fakeDriver()
    const sec = createScreenSecurity(d.driver)
    expect(sec.isSecureNow()).toBe(true)
    await sec.start(false)
    await sec.refresh()
    expect(d.calls).not.toContain(false)
    expect(sec.isSecureNow()).toBe(true)
  })

  it('nothing is cleared before start-up has read the setting', async () => {
    const d = fakeDriver()
    const sec = createScreenSecurity(d.driver)
    await sec.setAllowed(true)
    const h = sec.acquire()
    await h.ready
    h.release()
    await tick()
    expect(d.calls).toEqual([])
  })

  it('clears once the stored setting reads ON', async () => {
    const d = fakeDriver()
    const sec = createScreenSecurity(d.driver)
    await sec.start(true)
    expect(d.calls).toEqual([false])
    expect(sec.isSecureNow()).toBe(false)
  })
})

describe('sensitive surfaces (AC-82 / SR-21)', () => {
  it('with the setting on, acquire sets the flag and ready waits for the native call', async () => {
    const d = fakeDriver(false)
    const sec = createScreenSecurity(d.driver)
    void sec.start(true)
    await d.flush()
    expect(d.calls).toEqual([false])

    const h = sec.acquire()
    let ready = false
    void h.ready.then(() => (ready = true))
    await tick()
    expect(d.calls).toEqual([false, true])
    expect(ready).toBe(false)
    await d.flush()
    expect(ready).toBe(true)
    expect(sec.isSecureNow()).toBe(true)

    h.release()
    await d.flush()
    expect(d.calls).toEqual([false, true, false])
  })

  it('nested holds: closing the inner surface does not clear under the outer one', async () => {
    const d = fakeDriver()
    const sec = createScreenSecurity(d.driver)
    await sec.start(true)
    const outer = sec.acquire()
    await outer.ready
    const inner = sec.acquire()
    await inner.ready
    inner.release()
    inner.release() // idempotent
    await tick()
    expect(d.calls).toEqual([false, true])
    expect(sec.snapshot().holds).toBe(1)
    outer.release()
    await tick()
    expect(d.calls).toEqual([false, true, false])
  })

  it('a clear queued before a hold is taken does not run once the hold exists', async () => {
    const d = fakeDriver()
    const sec = createScreenSecurity(d.driver)
    void sec.start(true) // queues a clear
    const h = sec.acquire() // synchronously, before the queue runs
    await h.ready
    expect(d.calls).toEqual([])
    expect(sec.isSecureNow()).toBe(true)
    h.release()
    await tick()
    expect(d.calls).toEqual([false])
  })

  it('isSecureNow is false while a clear is queued or in flight', async () => {
    const d = fakeDriver(false)
    const sec = createScreenSecurity(d.driver)
    void sec.start(true)
    expect(sec.isSecureNow()).toBe(false)
    await tick()
    expect(d.calls).toEqual([false])
    expect(sec.isSecureNow()).toBe(false)
    await d.flush()
  })

  it('with the setting off a surface needs no native call and is ready at once', async () => {
    const d = fakeDriver()
    const sec = createScreenSecurity(d.driver)
    await sec.start(false)
    const h = sec.acquire()
    expect(sec.isSecureNow()).toBe(true) // the queued sync can only keep it set
    await h.ready
    h.release()
    await tick()
    expect(d.calls).toEqual([])
    expect(sec.isSecureNow()).toBe(true)
  })

  it('a failed set rejects ready (the surface must not render) and is retried next time', async () => {
    const d = fakeDriver()
    const errors: string[] = []
    const sec = createScreenSecurity(d.driver, (what) => errors.push(what))
    await sec.start(true)
    d.failNext(true)
    const h = sec.acquire()
    await expect(h.ready).rejects.toMatchObject({ code: 'no_activity' })
    expect(sec.snapshot().applied).toBeNull()
    expect(sec.isSecureNow()).toBe(false)
    h.release()
    await tick()
    d.failNext(false)
    const again = sec.acquire()
    await again.ready
    expect(d.calls.slice(-1)).toEqual([true])
    expect(errors.length).toBeGreaterThan(0)
  })

  it('a failed clear leaves the window secure', async () => {
    const d = fakeDriver()
    const sec = createScreenSecurity(d.driver)
    d.failNext(true)
    await sec.start(true)
    expect(sec.snapshot().applied).toBe(true)
    expect(sec.isSecureNow()).toBe(true)
  })
})

describe('the setting', () => {
  it('turning it off sets the flag at once; turning it on clears it only with no hold open', async () => {
    const d = fakeDriver()
    const sec = createScreenSecurity(d.driver)
    await sec.start(true)
    await sec.setAllowed(false)
    expect(d.calls).toEqual([false, true])
    const h = sec.acquire()
    await h.ready
    await sec.setAllowed(true)
    expect(d.calls).toEqual([false, true])
    h.release()
    await tick()
    expect(d.calls).toEqual([false, true, false])
  })

  it('refresh re-applies the wanted state after the activity was recreated', async () => {
    const d = fakeDriver()
    const sec = createScreenSecurity(d.driver)
    await sec.start(true)
    await sec.refresh()
    expect(d.calls).toEqual([false, false])
  })
})
