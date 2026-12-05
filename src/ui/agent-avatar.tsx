/**
 * AgentAvatar (README §5.2): an agent's flat shape in its colour with two round white dot eyes,
 * or the human's grey circle with initials. SVG, so it is crisp at every size from 20 to 96 dp.
 *
 * States:
 *   idle     plain
 *   working  a thin arc in the agent's colour circling the face (still under reduce motion)
 *   waiting  an amber count badge, top right ("needs you")
 *
 * The working arc and the badge sit OUTSIDE the face's box (absolute), so a state change never
 * shifts layout. Accessibility: one image element labelled "<name>", "<name>, working" or
 * "<name>, waiting on you, <n>"; pass `decorative` when the surrounding row already says who it is.
 */
import { useEffect, type ReactNode } from 'react'
import { StyleSheet, Text, View } from 'react-native'
import Animated, { cancelAnimation, Easing, useAnimatedStyle, useSharedValue, withRepeat, withTiming } from 'react-native-reanimated'
import Svg, { Circle, G, Path, Polygon, Rect } from 'react-native-svg'

import { agentIdentity, humanIdentity, type AgentShape } from './agent-identity'
import { colors as palettes, font, motion, useReduceMotion, useScheme, type Scheme } from './theme'

export type AvatarState = 'idle' | 'working' | 'waiting'

export const AVATAR_MIN = 20
export const AVATAR_MAX = 96

export function clampAvatarSize(size: number): number {
  if (!Number.isFinite(size)) return 40
  return Math.min(AVATAR_MAX, Math.max(AVATAR_MIN, Math.round(size)))
}

/** The accessible name for an avatar in a state. */
export function avatarLabel(name: string, state: AvatarState = 'idle', count = 0): string {
  if (state === 'working') return `${name}, working`
  if (state === 'waiting') return count > 0 ? `${name}, waiting on you, ${count}` : `${name}, waiting on you`
  return name
}

/** Badge text: the count, capped so it fits ("99+"). */
export function badgeText(count: number): string {
  return count > 99 ? '99+' : String(Math.max(0, Math.floor(count)))
}

/** Eye centres (viewBox units, 0..100) per shape: slightly above the shape's optical centre. */
const EYE_Y: Record<AgentShape, number> = {
  diamond: 46,
  squircle: 44,
  egg: 52,
  circle: 44,
  flower: 46,
  star: 47,
  triangle: 62,
  hexagon: 46,
  cloud: 56
}
const EYE_DX = 13
const EYE_R = 6

/** Where the left eye starts, in dp from the face's left edge (the folded stack keeps it clear, D8.1). */
export function leftEyeInset(size: number): number {
  return (size * (50 - EYE_DX - EYE_R)) / 100
}

/** A shape filling the 100×100 viewBox. Rounded joins come from a same-colour stroke. */
function ShapePath({ shape, color }: { shape: AgentShape; color: string }) {
  switch (shape) {
    case 'diamond':
      return <Rect x={17} y={17} width={66} height={66} rx={16} fill={color} transform="rotate(45 50 50)" />
    case 'squircle':
      return <Path d="M50,3 C87,3 97,13 97,50 C97,87 87,97 50,97 C13,97 3,87 3,50 C3,13 13,3 50,3 Z" fill={color} />
    case 'egg':
      return <Path d="M50,3 C76,3 92,36 92,60 C92,84 73,97 50,97 C27,97 8,84 8,60 C8,36 24,3 50,3 Z" fill={color} />
    case 'circle':
      return <Circle cx={50} cy={50} r={47} fill={color} />
    case 'flower': {
      // Scalloped: eight petals on a ring around a solid centre.
      const petals = Array.from({ length: 8 }, (_, i) => {
        const a = (i * Math.PI) / 4
        return <Circle key={i} cx={50 + 30 * Math.cos(a)} cy={50 + 30 * Math.sin(a)} r={17} fill={color} />
      })
      return (
        <G>
          {petals}
          <Circle cx={50} cy={50} r={34} fill={color} />
        </G>
      )
    }
    case 'star':
      return <Path d="M50,6 Q62,38 94,50 Q62,62 50,94 Q38,62 6,50 Q38,38 50,6 Z" fill={color} stroke={color} strokeWidth={8} strokeLinejoin="round" />
    case 'triangle':
      return <Polygon points="50,12 91,86 9,86" fill={color} stroke={color} strokeWidth={12} strokeLinejoin="round" />
    case 'hexagon':
      return <Polygon points="50,7 88,28.5 88,71.5 50,93 12,71.5 12,28.5" fill={color} stroke={color} strokeWidth={9} strokeLinejoin="round" />
    case 'cloud':
      return (
        <G>
          <Circle cx={29} cy={62} r={22} fill={color} />
          <Circle cx={52} cy={43} r={29} fill={color} />
          <Circle cx={73} cy={61} r={23} fill={color} />
          <Rect x={29} y={58} width={44} height={26} fill={color} />
        </G>
      )
  }
}

/**
 * Each shape's painted bounding box in viewBox units [x0, y0, x1, y1], including the same-colour
 * rounding stroke. The working arc is centred on this box (D2.1), not on the 100×100 square, so it
 * hugs every shape evenly. The human's initials disc fills the whole square.
 */
export const SHAPE_BOX: Record<AgentShape | 'human', readonly [number, number, number, number]> = {
  // 66² rect, rx 16, rotated 45°: half-diagonal 33√2 less the corner rounding 16(√2−1).
  diamond: [10, 10, 90, 90],
  squircle: [3, 3, 97, 97],
  egg: [8, 3, 92, 97],
  circle: [3, 3, 97, 97],
  // Petals of r 17 on a ring of r 30.
  flower: [3, 3, 97, 97],
  // Tips at 6 and 94 plus half the 8-unit stroke.
  star: [2, 2, 98, 98],
  // Vertices 50,12 · 91,86 · 9,86 plus half the 12-unit stroke.
  triangle: [3, 6, 97, 92],
  // Vertices x 12..88, y 7..93 plus half the 9-unit stroke.
  hexagon: [7.5, 2.5, 92.5, 97.5],
  // Lobes at (29,62 r22), (52,43 r29), (73,61 r23) over a base to y 84.
  cloud: [7, 14, 96, 84],
  human: [0, 0, 100, 100]
}

/** How much of the ring the moving arc covers. */
export const ARC_SWEEP = 0.28

export interface ArcGeometry {
  /** The ring's square box, in dp, relative to the avatar's top-left (may be negative). */
  left: number
  top: number
  /** Side of that box. Its centre is the rotation origin. */
  outer: number
  /** Ring centre inside the box (outer / 2) and its radius, at the stroke's middle. */
  c: number
  r: number
  stroke: number
  /** strokeDasharray for the moving arc. */
  dash: string
  /** Ring centre relative to the avatar's top-left: the centre of the shape's bounding box. */
  cx: number
  cy: number
}

/** Where the working ring sits for a shape at a size: centred on the shape's bounding box. */
export function workingArcGeometry(shape: AgentShape | 'human', size: number): ArcGeometry {
  const stroke = Math.max(1.5, size * 0.05)
  const gap = Math.max(1.5, size * 0.05)
  const k = size / 100
  const [x0, y0, x1, y1] = SHAPE_BOX[shape]
  const cx = ((x0 + x1) / 2) * k
  const cy = ((y0 + y1) / 2) * k
  const half = (Math.max(x1 - x0, y1 - y0) / 2) * k
  const r = half + gap + stroke / 2
  const outer = 2 * (r + stroke / 2)
  const circumference = 2 * Math.PI * r
  return { left: cx - outer / 2, top: cy - outer / 2, outer, c: outer / 2, r, stroke, dash: `${circumference * ARC_SWEEP} ${circumference}`, cx, cy }
}

function WorkingArc({ shape, size, color, still }: { shape: AgentShape | 'human'; size: number; color: string; still: boolean }) {
  const g = workingArcGeometry(shape, size)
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
  return (
    <Animated.View pointerEvents="none" testID="avatar-working-arc" style={[{ position: 'absolute', left: g.left, top: g.top, width: g.outer, height: g.outer }, spin]}>
      <Svg width={g.outer} height={g.outer}>
        {/* A faint full ring, so the moving arc reads as circling the face, not as a stray crescent. */}
        <Circle cx={g.c} cy={g.c} r={g.r} stroke={color} strokeOpacity={0.2} strokeWidth={g.stroke} fill="none" testID="avatar-working-track" />
        {/* The arc starts at 12 o'clock (rotated -90° about the ring centre), so standing still under
            reduce motion it sits at the top right, where a progress ring starts. */}
        <Circle
          cx={g.c}
          cy={g.c}
          r={g.r}
          stroke={color}
          strokeWidth={g.stroke}
          strokeLinecap="round"
          fill="none"
          strokeDasharray={g.dash}
          transform={`rotate(-90 ${g.c} ${g.c})`}
        />
      </Svg>
    </Animated.View>
  )
}

function WaitingBadge({ size, count, scheme }: { size: number; count: number; scheme: Scheme }) {
  const c = palettes[scheme]
  const d = Math.max(16, Math.round(size * 0.4))
  const ring = Math.max(1.5, d * 0.1)
  const text = count > 0 ? badgeText(count) : ''
  return (
    <View
      pointerEvents="none"
      testID="avatar-waiting-badge"
      style={{
        position: 'absolute',
        right: -d * 0.3,
        top: -d * 0.3,
        minWidth: d,
        height: d,
        paddingHorizontal: text.length > 1 ? d * 0.2 : 0,
        borderRadius: d / 2,
        borderWidth: ring,
        borderColor: c.canvas,
        backgroundColor: c.waiting,
        alignItems: 'center',
        justifyContent: 'center'
      }}
    >
      {text ? (
        // Ink on amber (about 8:1); white on amber fails contrast. Size follows the badge.
        <Text allowFontScaling={false} style={{ color: palettes.light.ink, fontFamily: font.medium, fontSize: Math.max(9, (d - 2 * ring) * 0.62), lineHeight: d - 2 * ring }}>
          {text}
        </Text>
      ) : null}
    </View>
  )
}

export function AgentAvatar({
  profile,
  human,
  size: rawSize = 40,
  state = 'idle',
  count = 0,
  scheme: forcedScheme,
  decorative = false,
  label
}: {
  /** Hermes profile name (`default` = Nick). Ignored when `human` is given. */
  profile?: string
  /** Render the human instead: a grey circle with initials. */
  human?: { name: string; initials?: string }
  size?: number
  state?: AvatarState
  /** Waiting count for the badge (state 'waiting'). */
  count?: number
  /** Force a scheme (the dev gallery shows both); defaults to the phone's. */
  scheme?: Scheme
  /** Hide from accessibility when the surrounding control already names the agent. */
  decorative?: boolean
  label?: string
}) {
  const systemScheme = useScheme()
  const scheme = forcedScheme ?? systemScheme
  const reduce = useReduceMotion()
  const size = clampAvatarSize(rawSize)
  const c = palettes[scheme]

  let face: ReactNode
  let name: string
  let accent: string
  let shape: AgentShape | 'human' = 'human'
  if (human) {
    const id = humanIdentity(human.name, human.initials)
    name = id.name
    accent = c.ink2
    face = (
      <View style={[StyleSheet.absoluteFill, { borderRadius: size / 2, backgroundColor: c.secondary, alignItems: 'center', justifyContent: 'center' }]}>
        <Text allowFontScaling={false} style={{ color: c.ink, fontFamily: font.medium, fontSize: Math.round(size * 0.36), lineHeight: Math.round(size * 0.44) }}>
          {id.initials}
        </Text>
      </View>
    )
  } else {
    const id = agentIdentity(profile ?? 'default', scheme)
    name = id.name
    accent = id.color
    shape = id.shape
    const eyeY = EYE_Y[id.shape]
    face = (
      <Svg width={size} height={size} viewBox="0 0 100 100">
        <ShapePath shape={id.shape} color={id.color} />
        <Circle cx={50 - EYE_DX} cy={eyeY} r={EYE_R} fill={id.eyes} />
        <Circle cx={50 + EYE_DX} cy={eyeY} r={EYE_R} fill={id.eyes} />
      </Svg>
    )
  }

  const a11y = label ?? avatarLabel(name, state, count)
  return (
    <View
      style={{ width: size, height: size }}
      accessible={!decorative}
      accessibilityRole={decorative ? undefined : 'image'}
      accessibilityLabel={decorative ? undefined : a11y}
      importantForAccessibility={decorative ? 'no-hide-descendants' : 'yes'}
      testID="agent-avatar"
    >
      {face}
      {state === 'working' ? <WorkingArc shape={shape} size={size} color={accent} still={reduce} /> : null}
      {state === 'waiting' ? <WaitingBadge size={size} count={count} scheme={scheme} /> : null}
    </View>
  )
}
