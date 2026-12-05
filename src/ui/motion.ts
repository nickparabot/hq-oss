/**
 * Shared motion helpers (README §5.5) over React Native's Animated (native driver): ease-out-quart
 * entrances at the token durations, exits at 75%. Reduce motion jumps straight to the end state.
 * Under Jest the animations resolve at once, so behaviour tests stay deterministic (the same
 * convention as src/ui/haptics.ts).
 *
 * Only transform and opacity are ever animated (both run on the native driver); layout never is.
 */
import { Animated, Easing } from 'react-native'

import { motion } from './theme'

export const ANIMATIONS_ON = process.env.NODE_ENV !== 'test'

let forced: boolean | null = null

/** Tests only: turn the animations on (or back to the default) to check the reduce-motion path. */
export function setAnimationsForTest(on: boolean | null): void {
  forced = on
}

/** Whether this build animates at all (off under Jest unless a test forces it). */
export function animationsOn(): boolean {
  return forced ?? ANIMATIONS_ON
}

/**
 * The one gate every animation goes through (D6b): animate only when animations are on and the OS
 * reduce-motion setting is off. Otherwise values jump to their end state.
 */
export function shouldAnimate(reduce: boolean): boolean {
  return animationsOn() && !reduce
}

export const EASE_OUT = Easing.bezier(...motion.bezier)

/**
 * Run `value` to `to` over `ms` (ease-out). `done` fires once the value has arrived (at once when
 * animations are off or reduce motion is on).
 */
export function animateTo(value: Animated.Value, to: number, ms: number, reduce: boolean, done?: () => void): Animated.CompositeAnimation | null {
  if (!shouldAnimate(reduce)) {
    value.setValue(to)
    done?.()
    return null
  }
  const run = Animated.timing(value, { toValue: to, duration: ms, easing: EASE_OUT, useNativeDriver: true })
  run.start(({ finished }) => {
    if (finished) done?.()
  })
  return run
}
