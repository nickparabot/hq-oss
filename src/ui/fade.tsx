/**
 * The canvas-colour fade behind floating chrome (README §5.4): content scrolls under the
 * FloatingHeader and the NavCapsule and dissolves into the canvas instead of colliding with them.
 * It is a tonal fade of the canvas itself, never a coloured gradient. Decorative and untouchable:
 * it never takes a tap or an accessibility focus.
 *
 * `edge="right"` (with `width`) fades the trailing edge of a strip that scrolls sideways (Home's
 * pinned agents), so a face cut by the edge reads as scrollable instead of hard-clipped.
 * `tone="surface"` fades into a sheet's surface instead (D7c: the bottom edge of a scrolling sheet).
 */
import { useId } from 'react'
import { StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native'
import Svg, { Defs, LinearGradient, Rect, Stop } from 'react-native-svg'

import { useTheme } from './theme'

export function CanvasFade({
  edge,
  height,
  width,
  tone = 'canvas',
  style
}: {
  edge: 'top' | 'bottom' | 'right'
  /** Thickness of a top or bottom fade. */
  height?: number
  /** Thickness of a right fade. */
  width?: number
  /** The colour it fades into: the canvas, or a sheet's surface (D7c). */
  tone?: 'canvas' | 'surface'
  style?: StyleProp<ViewStyle>
}) {
  const { colors: c } = useTheme()
  // One gradient id per instance: two fades on one screen must not share a <Defs> id.
  const id = `fade-${useId().replace(/[^A-Za-z0-9_-]/g, '')}`
  // Solid at the screen edge, clear towards the content. SVG wants the stops in ascending order.
  const stops: [string, number][] = edge === 'top' ? [['0', 1], ['0.45', 0.85], ['1', 0]] : [['0', 0], ['0.55', 0.85], ['1', 1]]
  const horizontal = edge === 'right'
  return (
    <View
      accessible={false}
      importantForAccessibility="no-hide-descendants"
      style={[styles.fade, styles[edge], horizontal ? { width } : { height }, style]}
      testID={`canvas-fade-${edge}`}
    >
      <Svg width="100%" height="100%" preserveAspectRatio="none">
        <Defs>
          <LinearGradient id={id} x1="0" y1="0" x2={horizontal ? '1' : '0'} y2={horizontal ? '0' : '1'}>
            {stops.map(([offset, opacity]) => (
              <Stop key={offset} offset={offset} stopColor={tone === 'surface' ? c.surface : c.canvas} stopOpacity={opacity} />
            ))}
          </LinearGradient>
        </Defs>
        <Rect x="0" y="0" width="100%" height="100%" fill={`url(#${id})`} />
      </Svg>
    </View>
  )
}

const styles = StyleSheet.create({
  fade: { position: 'absolute', pointerEvents: 'none' },
  top: { top: 0, left: 0, right: 0 },
  bottom: { bottom: 0, left: 0, right: 0 },
  right: { top: 0, bottom: 0, right: 0 }
})
