/**
 * First run (redesign README §6 mockup 06, slice D6a): the screen before any backend is paired.
 *
 *  - The agent family frames the "HQ" wordmark: six faces at slight rotations, some cropped by the
 *    screen's side edge. They live in two bands (above the wordmark and between it and the buttons)
 *    that clip their own overflow, so a face can never cover the text or a button on a short
 *    screen. D7: each face is fitted to its band's measured height, so a band edge never cuts one
 *    flat; only the side-edge bleed crops. They are decoration: hidden from accessibility and
 *    untouchable.
 *  - One primary action ("Pair a backend", QR icon), one secondary ("How pairing works", a sheet).
 *  - `hermes hq pair` is set in mono wherever it appears.
 *
 * Diagnostics and About keep their accessible names; they move from text links to header circles.
 */
import { router } from 'expo-router'
import { useState, type ReactNode } from 'react'
import { StyleSheet, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { APP_NAME } from '../app-info'
import { AgentAvatar } from './agent-avatar'
import { FloatingHeader, PillButton, useFloatingHeaderInset, type HeaderAction } from './buttons'
import { Sheet } from './sheet'
import { space, useThemedStyles, wordmark, type Theme } from './theme'

/** Diagnostics and About, as header circles (same accessible names as the old text links). */
export const WELCOME_ACTIONS: HeaderAction[] = [
  { icon: 'activity', accessibilityLabel: 'Diagnostics', onPress: () => router.push('/diagnostics'), testID: 'welcome-diagnostics' },
  { icon: 'info', accessibilityLabel: 'About', onPress: () => router.push('/about'), testID: 'welcome-about' }
]

/**
 * One face in a band. `y` is where it sits in the band's free height (0 = top, 1 = bottom), so a
 * face is never cut flat by a band edge, whatever the screen height. Only `left` / `right` may be
 * negative: that is the deliberate bleed off the screen's side edge.
 */
type Placed = { profile: string; size: number; rotate: number; y: number; left?: number | `${number}%`; right?: number | `${number}%` }

const TOP_BAND: Placed[] = [
  { profile: 'default', size: 84, rotate: -12, y: 0.3, left: '9%' },
  { profile: 'linus', size: 68, rotate: 9, y: 0, right: '14%' },
  { profile: 'leila', size: 92, rotate: 14, y: 1, left: -30 },
  { profile: 'meredith', size: 76, rotate: -10, y: 0.85, right: -12 }
]
// D7: the yellow cloud (Eileen) bleeds off the right edge like the orange and teal faces, instead
// of being cut flat by the band's bottom edge just above "Pair a backend".
const LOWER_BAND: Placed[] = [
  { profile: 'alex', size: 72, rotate: -14, y: 0.15, left: '10%' },
  { profile: 'eileen', size: 96, rotate: 8, y: 0.75, right: -30 }
]

/** Below this a face is a smudge, not a face: leave it out on very short screens. */
const MIN_FACE = 40

/** The height a square face takes when rotated (its bounding box). */
const rotatedExtent = (size: number, deg: number) => size * (Math.abs(Math.cos((deg * Math.PI) / 180)) + Math.abs(Math.sin((deg * Math.PI) / 180)))

/**
 * Fit a face to a band `height` tall: shrink it until its rotated box fits, then place it at `y` in
 * what is left. Exported for the layout test.
 */
export function fitFace(f: Placed, height: number): { size: number; top: number } | null {
  const extent = rotatedExtent(1, f.rotate)
  const size = Math.min(f.size, Math.floor(height / extent))
  if (size < MIN_FACE) return null
  const box = size * extent
  // The rotated box overhangs the square by (box - size) / 2 on each side.
  const top = (box - size) / 2 + f.y * (height - box)
  return { size, top }
}

function Band({ faces, flex, padTop = 0 }: { faces: Placed[]; flex: number; padTop?: number }) {
  const [height, setHeight] = useState(0)
  return (
    <View
      style={{ flex, marginTop: padTop, overflow: 'hidden' }}
      onLayout={(e) => setHeight(e.nativeEvent.layout.height)}
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      {faces.map((f) => {
        const fit = height > 0 ? fitFace(f, height) : null
        if (!fit) return null
        return (
          <View
            key={f.profile}
            style={{ position: 'absolute', top: fit.top, left: f.left, right: f.right, width: fit.size, height: fit.size, transform: [{ rotate: `${f.rotate}deg` }] }}
          >
            <AgentAvatar profile={f.profile} size={fit.size} decorative />
          </View>
        )
      })}
    </View>
  )
}

/** `On your computer, run hermes hq pair`, with the command in mono. */
function RunHint({ style }: { style: object }) {
  const s = useThemedStyles(styles)
  return (
    <Text style={style}>
      On your computer, run <Text style={s.monoInline}>hermes hq pair</Text>
    </Text>
  )
}

/**
 * D7: the hero sits lower (the top band takes more of the spare height) so the lower band, and the
 * dead gap it made between the tagline and the buttons, is smaller.
 */
const TOP_FLEX = 1.4
const LOWER_FLEX = 0.6

/**
 * `visaAction` is D11 A-V1's entry point ("Sign in with Muchiround Visa"), passed in by app/index so
 * this file stays free of the Visa client. It renders above Welcome's one primary action and is
 * null in a build without the App Link host.
 */
export function Welcome({ visaAction = null }: { visaAction?: ReactNode } = {}) {
  const s = useThemedStyles(styles)
  const top = useFloatingHeaderInset()
  const bottom = useSafeAreaInsets().bottom
  const [how, setHow] = useState(false)
  return (
    <View style={s.screen} testID="welcome">
      <Band faces={TOP_BAND} flex={TOP_FLEX} padTop={top} />
      <View style={s.centre}>
        <Text style={s.wordmark} accessibilityRole="header">
          {APP_NAME}
        </Text>
        <Text style={s.tagline}>Your agents, in your pocket.</Text>
        <Text style={s.tagline}>Decide, approve and steer from anywhere.</Text>
      </View>
      <Band faces={LOWER_BAND} flex={LOWER_FLEX} />
      <View style={[s.actions, { paddingBottom: bottom + space.lg }]}>
        {visaAction}
        <PillButton title="Pair a backend" icon="qrCode" onPress={() => router.push('/pair')} testID="welcome-pair" />
        <PillButton title="How pairing works" kind="secondary" onPress={() => setHow(true)} testID="welcome-how" />
        <RunHint style={s.hint} />
      </View>
      <FloatingHeader actions={WELCOME_ACTIONS} fade={false} />
      <HowPairingWorks visible={how} onClose={() => setHow(false)} />
    </View>
  )
}

const STEPS: { title: string; body: string; command?: boolean }[] = [
  { title: 'Start pairing on your computer', body: 'It shows a QR code and a code you can type. Both work once, for 5 minutes.', command: true },
  { title: 'Scan the code with this phone', body: 'Or type the code if the camera is off.' },
  { title: 'Confirm with your fingerprint or face', body: 'HQ makes a key for this backend in the phone’s secure hardware. The key never leaves the phone.' },
  { title: 'Approve the phone on your computer', body: 'Check that the key on the phone matches the one in the terminal, then answer y. Nothing is paired until you do.' }
]

export function HowPairingWorks({ visible, onClose }: { visible: boolean; onClose: () => void }) {
  const s = useThemedStyles(styles)
  return (
    <Sheet visible={visible} onClose={onClose} title="How pairing works">
      <View style={s.steps} testID="how-pairing-works">
        {STEPS.map((step, i) => (
          <View key={step.title} style={s.step} accessible accessibilityLabel={`Step ${i + 1}. ${step.title}. ${step.command ? 'Run hermes hq pair. ' : ''}${step.body}`}>
            <View style={s.stepNumber}>
              <Text style={s.stepNumberText}>{i + 1}</Text>
            </View>
            <View style={s.stepText}>
              <Text style={s.stepTitle}>{step.title}</Text>
              {step.command ? (
                <View style={s.command}>
                  <Text style={s.commandText} selectable>
                    hermes hq pair
                  </Text>
                </View>
              ) : null}
              <Text style={s.stepBody}>{step.body}</Text>
            </View>
          </View>
        ))}
        <PillButton title="Got it" kind="secondary" onPress={onClose} />
      </View>
    </Sheet>
  )
}

const STEP_DOT = 28

const styles = (t: Theme) =>
  StyleSheet.create({
    screen: { flex: 1, backgroundColor: t.colors.canvas },
    centre: { alignItems: 'center', paddingHorizontal: t.space.screen, paddingVertical: t.space.md, gap: t.space.xxs },
    wordmark: { ...wordmark, color: t.colors.ink, marginBottom: t.space.xs },
    tagline: { ...t.type.body, color: t.colors.ink2, textAlign: 'center' },
    actions: { paddingHorizontal: t.space.screen, paddingTop: t.space.md, gap: t.space.sm },
    hint: { ...t.type.caption, color: t.colors.ink2, textAlign: 'center', marginTop: t.space.xxs },
    monoInline: t.type.monoSmall,
    steps: { gap: t.space.lg, paddingTop: t.space.xs },
    step: { flexDirection: 'row', gap: t.space.sm },
    stepNumber: { width: STEP_DOT, height: STEP_DOT, borderRadius: t.radius.circle(STEP_DOT), backgroundColor: t.colors.secondary, alignItems: 'center', justifyContent: 'center' },
    stepNumberText: { ...t.type.captionMedium, color: t.colors.ink },
    stepText: { flex: 1, gap: t.space.xxs },
    stepTitle: { ...t.type.bodyMedium, color: t.colors.ink },
    stepBody: { ...t.type.callout, color: t.colors.ink2 },
    command: { alignSelf: 'flex-start', backgroundColor: t.colors.canvas, borderRadius: t.radius.inner, paddingHorizontal: t.space.sm, paddingVertical: t.space.xxs, marginVertical: t.space.xxs },
    commandText: { ...t.type.mono, color: t.colors.ink }
  })
