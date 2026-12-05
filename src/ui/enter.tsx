/**
 * Motion pass (D6b, README §5.5). Three small primitives on the motion tokens, all of them
 * transform/opacity only (native driver) and all of them gated by `shouldAnimate(reduce)`: under
 * the OS reduce-motion setting (and under Jest) every value sits at its end state.
 *
 *  - Enter: a card fades in and rises 8 dp over 300 ms (ease-out); with `visible={false}` it
 *    leaves at 75% of that and then calls `onExited`.
 *  - Presence: keeps a card mounted while it leaves, so a dismissed card animates out instead of
 *    vanishing. Without animation it mounts and unmounts at once (no stale frame).
 *  - FadeIn: opacity only, 200 ms. Streamed assistant text fades in as it arrives.
 *  - usePressScale: a subtle 0.97 press scale for pills.
 */
import { useEffect, useState, type ReactNode } from 'react'
import { Animated, type StyleProp, type ViewStyle } from 'react-native'

import { animateTo, shouldAnimate } from './motion'
import { motion, space, useReduceMotion } from './theme'

/** How far a card rises as it enters. */
export const ENTER_RISE = space.xs
/** The pressed size of a pill. */
export const PRESS_SCALE = 0.97

export function Enter({
  children,
  visible = true,
  onExited,
  ms = motion.duration.base,
  rise = ENTER_RISE,
  style,
  testID
}: {
  children?: ReactNode
  visible?: boolean
  onExited?: () => void
  ms?: number
  rise?: number
  style?: StyleProp<ViewStyle>
  testID?: string
}) {
  const reduce = useReduceMotion()
  // Starts hidden only when it will actually animate in; otherwise it is drawn at rest.
  const [progress] = useState(() => new Animated.Value(shouldAnimate(reduce) ? 0 : 1))
  useEffect(() => {
    const run = visible ? animateTo(progress, 1, ms, reduce) : animateTo(progress, 0, motion.exit(ms), reduce, onExited)
    return () => run?.stop()
  }, [visible, progress, ms, reduce, onExited])
  const translateY = progress.interpolate({ inputRange: [0, 1], outputRange: [rise, 0] })
  return (
    <Animated.View style={[style, { opacity: progress, transform: [{ translateY }] }]} testID={testID}>
      {children}
    </Animated.View>
  )
}

/** Mounts `children` while `show`, and keeps the last ones on screen while they animate out. */
export function Presence({ show, children, style }: { show: boolean; children?: ReactNode; style?: StyleProp<ViewStyle> }) {
  const reduce = useReduceMotion()
  const animate = shouldAnimate(reduce)
  const [leaving, setLeaving] = useState(false)
  const [last, setLast] = useState<ReactNode>(show ? children : null)
  const [prevShow, setPrevShow] = useState(show)
  // Derived during render (the Sheet pattern): remember what was shown, and start the exit.
  if (show !== prevShow) {
    setPrevShow(show)
    setLeaving(!show && animate)
  }
  if (show && last !== children) setLast(children)
  if (!animate) return show ? <>{children}</> : null
  if (!show && !leaving) return null
  return (
    <Enter visible={show} onExited={() => setLeaving(false)} style={style}>
      {show ? children : last}
    </Enter>
  )
}

/**
 * Fades `children` in once, on mount. `enabled={false}` draws it at rest from the first frame: an
 * assistant reply that was already finished when the screen opened (history) does not fade; one
 * that arrives while streaming does.
 */
export function FadeIn({ children, enabled = true, ms = motion.duration.fast, style, testID }: { children?: ReactNode; enabled?: boolean; ms?: number; style?: StyleProp<ViewStyle>; testID?: string }) {
  const reduce = useReduceMotion()
  const [opacity] = useState(() => new Animated.Value(enabled && shouldAnimate(reduce) ? 0 : 1))
  useEffect(() => {
    const run = animateTo(opacity, 1, ms, reduce)
    return () => run?.stop()
  }, [opacity, ms, reduce])
  return (
    <Animated.View style={[style, { opacity }]} testID={testID}>
      {children}
    </Animated.View>
  )
}

/** A pill's press scale: down on press-in, back on press-out (none under reduce motion). */
export function usePressScale(): { scale: Animated.Value; onPressIn: () => void; onPressOut: () => void } {
  const reduce = useReduceMotion()
  const [scale] = useState(() => new Animated.Value(1))
  return {
    scale,
    onPressIn: () => {
      // Reduce motion: no scale at all (not an instant jump to the pressed size).
      if (!shouldAnimate(reduce)) return
      animateTo(scale, PRESS_SCALE, motion.exit(motion.duration.fast), reduce)
    },
    onPressOut: () => {
      animateTo(scale, 1, motion.duration.fast, reduce)
    }
  }
}
