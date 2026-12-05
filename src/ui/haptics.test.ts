import * as Haptics from 'expo-haptics'

import { createHaptics, haptics } from './haptics'

function fakeImpl(fail = false) {
  const calls: string[] = []
  const go = (name: string) => {
    calls.push(name)
    return fail ? Promise.reject(new Error('no vibrator')) : Promise.resolve()
  }
  return {
    calls,
    impl: {
      ImpactFeedbackStyle: Haptics.ImpactFeedbackStyle,
      NotificationFeedbackType: Haptics.NotificationFeedbackType,
      impactAsync: (s: Haptics.ImpactFeedbackStyle) => go(`impact:${s}`),
      selectionAsync: () => go('selection'),
      notificationAsync: (t: Haptics.NotificationFeedbackType) => go(`notification:${t}`)
    } as unknown as Parameters<typeof createHaptics>[0]
  }
}

describe('haptics', () => {
  it('maps the five cues onto expo-haptics', () => {
    const { calls, impl } = fakeImpl()
    const h = createHaptics(impl, true)
    h.tick()
    h.selection()
    h.success()
    h.warning()
    h.error()
    expect(calls).toEqual(['impact:light', 'selection', 'notification:success', 'notification:warning', 'notification:error'])
  })

  it('is a no-op when disabled (tests) and never throws on an unsupported device', async () => {
    const off = fakeImpl()
    createHaptics(off.impl, false).tick()
    expect(off.calls).toEqual([])
    const broken = fakeImpl(true)
    expect(() => createHaptics(broken.impl, true).error()).not.toThrow()
    const throwing = createHaptics({ ...broken.impl, selectionAsync: () => { throw new Error('missing module') } } as never, true)
    expect(() => throwing.selection()).not.toThrow()
    await Promise.resolve()
  })

  it('the app instance is silent under Jest', () => {
    expect(() => haptics.success()).not.toThrow()
  })
})
