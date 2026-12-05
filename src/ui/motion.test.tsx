/**
 * D6b motion pass: every animation goes through one gate (`shouldAnimate`), animates transform or
 * opacity only, and does nothing under the OS reduce-motion setting. Jest turns animations off by
 * default, so these tests force them on to exercise both paths.
 */
import { act, fireEvent, render, screen } from '@testing-library/react-native'
import { AccessibilityInfo, Animated, StyleSheet, Text, View } from 'react-native'

import { PillButton } from './buttons'
import { HoldToConfirm } from './decision'
import { Enter, FadeIn, Presence } from './enter'
import { setAnimationsForTest, shouldAnimate } from './motion'
import { useReduceMotion } from './theme'

/** Lets the reduce-motion read resolve (and be remembered for later mounts). */
function Probe() {
  const reduce = useReduceMotion()
  return <Text testID="probe">{reduce ? 'reduce' : 'full'}</Text>
}

async function settle(reduce: boolean) {
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(reduce)
  await render(<Probe />)
  await act(async () => {
    await Promise.resolve()
  })
  expect(screen.getByTestId('probe').props.children).toBe(reduce ? 'reduce' : 'full')
  await screen.unmount()
}

const style = (id: string) => StyleSheet.flatten(screen.getByTestId(id, { includeHiddenElements: true }).props.style) as Record<string, unknown>

/** Every property a timing animation drives must be transform or opacity (native driver). */
function expectNativeOnly(timing: jest.SpyInstance) {
  for (const call of timing.mock.calls) expect(call[1]).toMatchObject({ useNativeDriver: true })
}

describe('D6b motion pass', () => {
  let timing: jest.SpyInstance
  beforeEach(() => {
    setAnimationsForTest(true)
    timing = jest.spyOn(Animated, 'timing')
  })
  afterEach(() => {
    setAnimationsForTest(null)
    jest.restoreAllMocks()
  })

  it('the gate: animate only with animations on and reduce motion off', () => {
    expect(shouldAnimate(false)).toBe(true)
    expect(shouldAnimate(true)).toBe(false)
    setAnimationsForTest(false)
    expect(shouldAnimate(false)).toBe(false)
  })

  it('reduce motion off: cards enter, text fades in, pills scale, the hold fill slides (native driver only)', async () => {
    await settle(false)
    await render(
      <>
        <Enter testID="card">
          <Text>Card</Text>
        </Enter>
        <FadeIn testID="reply">
          <Text>Reply</Text>
        </FadeIn>
        <PillButton title="Go" onPress={() => undefined} testID="pill" />
        <HoldToConfirm label="Hold to approve once" enabledAt={0} disabled={false} holdMs={1200} onConfirm={() => undefined} />
      </>
    )
    // Both start from rest-minus-motion and are driven by timings.
    expect(timing).toHaveBeenCalledTimes(2)
    await fireEvent(screen.getByTestId('pill'), 'pressIn')
    expect(timing).toHaveBeenCalledTimes(3)
    await fireEvent(screen.getByTestId('approve-hold'), 'pressIn')
    expect(timing).toHaveBeenCalledTimes(4)
    expectNativeOnly(timing)
    // The hold fill moves by transform, never by width (layout).
    expect(style('approve-hold-fill')).not.toHaveProperty('width')
    expect(style('approve-hold-fill').transform).toBeTruthy()
  })

  it('reduce motion on: nothing animates; cards, text and pills sit at rest from the first frame', async () => {
    await settle(true)
    await render(
      <>
        <Enter testID="card">
          <Text>Card</Text>
        </Enter>
        <FadeIn testID="reply">
          <Text>Reply</Text>
        </FadeIn>
        <PillButton title="Go" onPress={() => undefined} testID="pill" />
        <HoldToConfirm label="Hold to approve once" enabledAt={0} disabled={false} holdMs={1200} onConfirm={() => undefined} />
      </>
    )
    expect(style('card').opacity).toBe(1)
    expect(style('card').transform).toEqual([{ translateY: 0 }])
    expect(style('reply').opacity).toBe(1)
    await fireEvent(screen.getByTestId('pill'), 'pressIn')
    await fireEvent(screen.getByTestId('approve-hold'), 'pressIn')
    expect(style('pill-scale').transform).toEqual([{ scale: 1 }])
    expect(timing).not.toHaveBeenCalled()
  })

  it('reduce motion on: a dismissed card leaves at once (no exit animation, no stale frame)', async () => {
    await settle(true)
    const card = (show: boolean) => (
      <View testID="root">
        <Presence show={show}>
          <Text>Leaving card</Text>
        </Presence>
      </View>
    )
    const view = await render(card(true))
    expect(view.getByText('Leaving card')).toBeTruthy()
    await view.rerender(card(false))
    expect(view.queryByText('Leaving card')).toBeNull()
    expect(timing).not.toHaveBeenCalled()
  })

  it('a reply already finished when the screen opens does not fade (history stays still)', async () => {
    await settle(false)
    await render(
      <FadeIn enabled={false} testID="reply">
        <Text>Old reply</Text>
      </FadeIn>
    )
    expect(style('reply').opacity).toBe(1)
  })
})
