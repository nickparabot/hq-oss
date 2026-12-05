/**
 * D7: an indeterminate spinner with a visible track. The platform ActivityIndicator draws a bare
 * arc (no track on Android), which reads as a stray mark at low contrast; this one draws the full
 * ring faintly and turns an arc over it, the same construction as the agent "working" arc. Under
 * reduce motion the arc stands still at 12 o'clock. Decoration only: the caller says in words what
 * is happening, so it is hidden from accessibility.
 */
import { useEffect } from 'react'
import Animated, { cancelAnimation, Easing, useAnimatedStyle, useSharedValue, withRepeat, withTiming } from 'react-native-reanimated'
import Svg, { Circle } from 'react-native-svg'

import { motion, useReduceMotion, useTheme, type Colors } from './theme'

const SIZE = 24
const STROKE = 2.5
/** The share of the ring the moving arc covers. */
const SWEEP = 0.28
/** Track opacity: visible on the canvas and the surface in both themes, still quieter than the arc. */
export const SPINNER_TRACK_OPACITY = 0.25

export function Spinner({ color = 'ink2', testID = 'spinner' }: { color?: keyof Colors; testID?: string }) {
  const { colors: c } = useTheme()
  const still = useReduceMotion()
  const turn = useSharedValue(0)
  useEffect(() => {
    if (still) {
      cancelAnimation(turn)
      turn.value = 0
      return
    }
    turn.value = withRepeat(withTiming(360, { duration: motion.spinMs, easing: Easing.linear }), -1, false)
    return () => cancelAnimation(turn)
  }, [still, turn])
  const spin = useAnimatedStyle(() => ({ transform: [{ rotate: `${turn.value}deg` }] }))
  const r = (SIZE - STROKE) / 2
  const mid = SIZE / 2
  const circumference = 2 * Math.PI * r
  const tint = c[color]
  return (
    <Animated.View
      style={[{ width: SIZE, height: SIZE }, spin]}
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      testID={testID}
    >
      <Svg width={SIZE} height={SIZE}>
        <Circle cx={mid} cy={mid} r={r} stroke={tint} strokeOpacity={SPINNER_TRACK_OPACITY} strokeWidth={STROKE} fill="none" testID={`${testID}-track`} />
        <Circle
          cx={mid}
          cy={mid}
          r={r}
          stroke={tint}
          strokeWidth={STROKE}
          strokeLinecap="round"
          fill="none"
          strokeDasharray={`${circumference * SWEEP} ${circumference}`}
          transform={`rotate(-90 ${mid} ${mid})`}
        />
      </Svg>
    </Animated.View>
  )
}
