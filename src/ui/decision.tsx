/**
 * Decision UI building blocks (A4 / PRD S3): the inline request card used by Chat and the Inbox,
 * the hold-to-confirm Approve button, and the full-command block.
 *
 * Rules carried by these components (threat model B.6, SR-21, PRD AC-22):
 *  - Nothing approves from a card: T1 cards offer Review (opens the detail screen) and Deny.
 *  - T0 cards offer the recommended option as the primary button, plus Other options.
 *  - Read-only cards (sudo / secret / vault) say "Answer on Desktop or the CLI" and offer only
 *    Deny / Cancel. There is never a password or secret field (D-2, SR-1).
 *  - Every card renders only on a FLAG_SECURE window (SecureSurface, AC-82 / R-SCR-1).
 *  - Commands are monospace, never ellipsised, in a box that scrolls vertically to the end
 *    (Security A4 B-1), with a line count. D6b: real lines are not wrapped (a horizontal scroll per
 *    box, with a line-number gutter), so the count on screen is the real one. Hidden codepoints (bidi, zero-width, control, ANSI) are
 *    drawn as ⟨U+XXXX⟩ under a warning (A4 B-3, src/chat/visible-text.ts).
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { ActivityIndicator, Animated, Easing, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'

import { answerable, type HeldRequest } from '../chat/requests'
import { visibleText } from '../chat/visible-text'
import { SOURCE_LABEL } from '../decisions/inbox'
import { haptics } from './haptics'
import { usePressScale } from './enter'
import { Icon } from './icon'
import { EASE_OUT, shouldAnimate } from './motion'
import { SecureSurface } from './secure-surface'
import { motion, useReduceMotion, useThemedStyles, type Theme } from './theme'

/** How close (dp) to the bottom counts as "scrolled to the end". */
const END_SLOP = 8

function plural(n: number, one: string): string {
  return `${n.toLocaleString('en')} ${one}${n === 1 ? '' : 's'}`
}

/** The banner shown above a command or text that had hidden codepoints escaped (A4 B-3). */
export function HiddenCharsWarning({ count, testID = 'hidden-chars' }: { count: number; testID?: string }) {
  const s = useThemedStyles(blockStyles)
  if (count <= 0) return null
  return (
    <View style={s.warn} accessibilityRole="alert">
      <Icon name="alert" color="waitingInk" size="sm" />
      <Text style={s.warnText} testID={testID}>
        {`${plural(count, 'hidden or control character')} shown as ⟨U+XXXX⟩. They can make text look different from what runs. Deny unless you expected them.`}
      </Text>
    </View>
  )
}

/**
 * The full command: every line reachable by scrolling the box vertically (nested in the page's
 * scroll), long lines scrolled sideways rather than wrapped, hidden codepoints escaped. `onReadToEnd` fires once the bottom of
 * the text has been on screen (at once when it fits). D4: JetBrains Mono on the surface tone, no
 * outline (README §5.3, A5).
 */
export function CommandBlock({ command, testID, onReadToEnd }: { command: string; testID?: string; onReadToEnd?: () => void }) {
  const s = useThemedStyles(blockStyles)
  const shown = visibleText(command)
  const lines = shown.text === '' ? 0 : shown.text.split('\n').length
  // Measurements live in a ref (no re-render per scroll event). `done` belongs to one text: a new
  // command starts unread (the approval screen also remounts on a content change).
  const box = useRef({ command, height: 0, content: 0, y: 0, done: false })
  const measure = (m: Partial<{ height: number; content: number; y: number }>) => {
    if (box.current.command !== command) box.current = { command, height: 0, content: 0, y: 0, done: false }
    const b = Object.assign(box.current, m)
    if (b.done || b.height <= 0 || b.content <= 0) return
    if (b.y + b.height >= b.content - END_SLOP) {
      b.done = true
      onReadToEnd?.()
    }
  }
  return (
    <View style={s.blockWrap}>
      <HiddenCharsWarning count={shown.hidden} />
      <ScrollView
        nestedScrollEnabled
        persistentScrollbar
        scrollEventThrottle={32}
        style={s.command}
        contentContainerStyle={s.commandInner}
        testID={testID}
        onLayout={(e) => measure({ height: e.nativeEvent.layout.height })}
        onContentSizeChange={(_w, h) => measure({ content: h })}
        onScroll={(e) => {
          const n = e.nativeEvent
          measure({ y: n.contentOffset.y, height: n.layoutMeasurement.height, content: n.contentSize.height })
        }}
      >
        <View style={s.rows}>
          {lines > 0 ? (
            <Text style={s.gutter} testID={testID ? `${testID}-gutter` : undefined} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
              {gutterText(lines)}
            </Text>
          ) : null}
          {/* D6b: real lines never wrap. The text sits in its own horizontal scroll, so a long line
              stays one line (a 2-line command reads as 2 lines) and the gutter keeps its numbers. */}
          <ScrollView horizontal nestedScrollEnabled style={s.across} contentContainerStyle={s.acrossInner} testID={testID ? `${testID}-across` : undefined}>
            <Text selectable style={s.mono} accessibilityLabel={`Command: ${shown.text}`}>
              {shown.text || '(no command text)'}
            </Text>
          </ScrollView>
        </View>
      </ScrollView>
      <Text style={s.meta} testID={testID ? `${testID}-meta` : undefined}>
        {`${plural(lines, 'line')} · ${plural([...command].length, 'character')}${lines > 12 ? ' · scroll inside the box to read it all' : ''}`}
      </Text>
    </View>
  )
}

/** One number per real line, "1\n2\n3": the gutter beside a command, line-for-line. */
export function gutterText(lines: number): string {
  return Array.from({ length: lines }, (_, i) => String(i + 1)).join('\n')
}

const blockStyles = (t: Theme) =>
  StyleSheet.create({
    blockWrap: { gap: t.space.xs },
    command: { backgroundColor: t.colors.surface, borderRadius: t.radius.inner, maxHeight: 320 },
    commandInner: { paddingVertical: t.space.md },
    rows: { flexDirection: 'row' },
    // The gutter is quiet (ink-3) and pinned: it does not scroll sideways with the text.
    gutter: { ...t.type.mono, color: t.colors.ink3, textAlign: 'right', paddingLeft: t.space.md, paddingRight: t.space.sm },
    across: { flex: 1 },
    acrossInner: { paddingRight: t.space.md },
    mono: { ...t.type.mono, color: t.colors.ink },
    meta: { ...t.type.caption, color: t.colors.ink2 },
    warn: { flexDirection: 'row', gap: t.space.xs, alignItems: 'flex-start', backgroundColor: t.colors.waitingTint, borderRadius: t.radius.inner, padding: t.space.sm },
    warnText: { ...t.type.calloutMedium, color: t.colors.waitingInk, flex: 1 }
  })

/** Rising haptic ticks across one hold (README §5.5): this many, evenly spaced. */
export const HOLD_TICKS = 4

/**
 * HoldToApprove (README §5.6): a pill whose fill grows from the leading edge (rounded) while it is
 * held, with a light haptic tick at each step. Enabled only after `enabledAt` (the >= 1 s dwell),
 * then a press-and-hold; a tap does nothing. Screen readers get a "Confirm" action instead of the
 * hold. Reduce motion: the fill does not sweep; the label alone says "Keep holding…". The success
 * / error haptic after the biometric is the screen's (it knows the outcome).
 */
export function HoldToConfirm({ label, enabledAt, disabled, holdMs, onConfirm, busy = false, testID = 'approve-hold' }: { label: string; enabledAt: number; disabled: boolean; holdMs: number; onConfirm: () => void; busy?: boolean; testID?: string }) {
  const s = useThemedStyles(holdStyles)
  const reduce = useReduceMotion()
  const [now, setNow] = useState(() => Date.now())
  const [holding, setHolding] = useState(false)
  const [width, setWidth] = useState(0)
  const [fill] = useState(() => new Animated.Value(0))
  const ticks = useRef<ReturnType<typeof setTimeout>[]>([])
  const waiting = now < enabledAt
  useEffect(() => {
    if (!waiting) return
    const t = setTimeout(() => setNow(Date.now()), Math.max(50, enabledAt - Date.now()))
    return () => clearTimeout(t)
  }, [waiting, enabledAt, now])
  const off = disabled || waiting
  const stopTicks = () => {
    ticks.current.forEach(clearTimeout)
    ticks.current = []
  }
  useEffect(() => stopTicks, [])
  const start = () => {
    setHolding(true)
    stopTicks()
    for (let i = 1; i <= HOLD_TICKS; i += 1) ticks.current.push(setTimeout(() => haptics.tick(), Math.round((holdMs * i) / (HOLD_TICKS + 1))))
    fill.stopAnimation()
    if (!shouldAnimate(reduce)) return fill.setValue(0)
    fill.setValue(0)
    Animated.timing(fill, { toValue: 1, duration: holdMs, easing: Easing.linear, useNativeDriver: true }).start()
  }
  const end = () => {
    setHolding(false)
    stopTicks()
    fill.stopAnimation()
    if (!shouldAnimate(reduce)) return fill.setValue(0)
    Animated.timing(fill, { toValue: 0, duration: motion.exit(motion.duration.fast), easing: EASE_OUT, useNativeDriver: true }).start()
  }
  // The fill spans the pill and slides in from the leading edge (D6b: transform only, on the
  // native driver; never an animated width). It always shows at least a full circle, so its
  // leading edge is round (README §6, 03); the pill clips the rest.
  const fillShift = useMemo(() => fill.interpolate({ inputRange: [0, 1], outputRange: [-Math.max(width - s.fill.minWidth, 0), 0] }), [fill, width, s.fill.minWidth])
  const text = busy ? 'Approving…' : waiting ? 'Read the command first…' : holding ? 'Keep holding…' : label
  return (
    <Pressable
      disabled={off}
      onPressIn={start}
      onPressOut={end}
      onLongPress={() => {
        stopTicks()
        onConfirm()
      }}
      delayLongPress={holdMs}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint="Press and hold to confirm"
      accessibilityState={{ disabled: off, busy }}
      accessibilityActions={off ? [] : [{ name: 'longpress', label: 'Confirm' }]}
      onAccessibilityAction={(e) => {
        if (!off && e.nativeEvent.actionName === 'longpress') onConfirm()
      }}
      onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
      testID={testID}
      style={[s.hold, off && !busy && s.off]}
    >
      <Animated.View
        pointerEvents="none"
        importantForAccessibility="no-hide-descendants"
        style={[s.fill, { transform: [{ translateX: fillShift }], opacity: holding && !off ? 1 : 0 }]}
        testID={`${testID}-fill`}
      />
      <View style={s.labelRow} pointerEvents="none">
        {busy ? <ActivityIndicator color={s.label.color} accessibilityElementsHidden importantForAccessibility="no-hide-descendants" /> : <Icon name="fingerprint" color="risk" />}
        <Text style={s.label}>{text}</Text>
      </View>
    </Pressable>
  )
}

/** The name the redesign gives the control (README §5.6). */
export const HoldToApprove = HoldToConfirm

const holdStyles = (t: Theme) =>
  StyleSheet.create({
    hold: { minHeight: t.size.primaryTap, borderRadius: t.radius.pill, backgroundColor: t.colors.secondary, alignItems: 'center', justifyContent: 'center', paddingHorizontal: t.space.lg, overflow: 'hidden' },
    off: { opacity: 0.45 },
    fill: { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, minWidth: t.size.primaryTap, borderRadius: t.radius.pill, backgroundColor: t.colors.riskTint },
    labelRow: { flexDirection: 'row', alignItems: 'center', gap: t.space.xs },
    label: { ...t.type.bodyMedium, color: t.colors.ink }
  })

/** The connection / delivery line over a request (AC-27 and the stale / failed states). */
export function StateLine({ req }: { req: HeldRequest }) {
  const s = useThemedStyles(stateStyles)
  if (req.state === 'stale') return <Text style={[s.line, s.warn]}>Reconnecting. You can answer when the backend is back.</Text>
  if (req.state === 'sending') return <Text style={s.line}>Sending…</Text>
  if (req.state === 'failed') return <Text style={[s.line, s.risk]}>Not delivered{req.error ? ` (${req.error})` : ''}. Try again.</Text>
  if (req.state === 'superseded') return <Text style={s.line}>{endedText(req)}</Text>
  return null
}

const stateStyles = (t: Theme) =>
  StyleSheet.create({
    line: { ...t.type.callout, color: t.colors.ink2 },
    warn: { color: t.colors.waitingInk },
    risk: { color: t.colors.risk }
  })

/** AC-27. The backend doesn't say which surface answered, so neither do we. */
export function endedText(req: Pick<HeldRequest, 'ended'>): string {
  const at = req.ended ? new Date(req.ended.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ''
  return req.ended?.reason === 'expired' ? `Expired${at ? ` (${at})` : ''}. Nothing was sent; an expired approval counts as Deny.` : `Already answered on another device or app${at ? ` (seen at ${at})` : ''}. Nothing was sent from this phone.`
}

export const DESKTOP_ONLY = 'Answer on Desktop or the CLI. The phone never asks for passwords or secrets.'

export interface CardActions {
  onReview: (r: HeldRequest) => void
  onRefuse: (r: HeldRequest) => void
  /** T0 one-tap answer with the recommended option (single, single-choice question only). */
  onQuick: (r: HeldRequest, choice: string) => void
}

/** Inline card for a server request (Chat, AC-19). Same rules as the Inbox (AC-21 to AC-27). */
export function RequestCard({ req, actions, context, readOnlyText }: { req: HeldRequest; actions: CardActions; context?: string; readOnlyText?: string }) {
  return (
    <SecureSurface pending={null} compact>
      <RequestCardBody req={req} actions={actions} context={context} readOnlyText={readOnlyText} />
    </SecureSurface>
  )
}

/** `readOnlyText`: this phone's role may not answer (HQ D11, spec 3.1): no buttons, who decides. */
function RequestCardBody({ req, actions, context, readOnlyText }: { req: HeldRequest; actions: CardActions; context?: string; readOnlyText?: string }) {
  const s = useThemedStyles(cardStyles)
  const live = answerable(req)
  const q = req.clarify?.questions
  const quick = req.kind === 'clarify' && q && q.length === 1 && !q[0].multi && q[0].choices.length > 0 ? q[0].choices[0] : null
  // D6b: HQ quiet. A surface card with no outline; the kind line carries the tone in words.
  return (
    <View style={s.card} accessibilityRole="alert" testID={`request-${req.kind}`}>
      <Text style={[s.kind, req.tier === 'T1' ? s.risk : s.waiting]}>{req.tier === 'T1' ? 'High risk · Approval' : SOURCE_LABEL[req.kind]}</Text>
      <Text style={s.question}>{cardQuestion(req)}</Text>
      {context ? <Text style={s.context}>{context}</Text> : null}
      {req.tier === 'RO' ? <Text style={s.body}>{DESKTOP_ONLY}</Text> : null}
      <StateLine req={req} />
      {readOnlyText ? (
        <Text style={s.body} testID="decides-this">
          {readOnlyText}
        </Text>
      ) : req.state === 'superseded' ? null : (
        <View style={s.actions}>
          {req.tier === 'T1' ? (
            <>
              <CardButton label="Deny" danger disabled={!live} onPress={() => actions.onRefuse(req)} />
              <CardButton label="Review" primary disabled={req.state === 'sending'} onPress={() => actions.onReview(req)} />
            </>
          ) : req.tier === 'T0' ? (
            <>
              {quick ? <CardButton label={quick} primary disabled={!live} onPress={() => actions.onQuick(req, quick)} hint="Recommended" /> : null}
              <CardButton label={quick ? 'Other options' : 'Answer'} primary={!quick} disabled={!live} onPress={() => actions.onReview(req)} />
            </>
          ) : (
            <CardButton label={req.kind === 'sudo' ? 'Deny' : 'Cancel request'} danger disabled={!live} onPress={() => actions.onRefuse(req)} />
          )}
        </View>
      )}
    </View>
  )
}

const cardStyles = (t: Theme) =>
  StyleSheet.create({
    card: { backgroundColor: t.colors.surface, borderRadius: t.radius.card, padding: t.space.md, gap: t.space.xs, marginHorizontal: t.space.sm, marginBottom: t.space.xs },
    kind: t.type.captionMedium,
    risk: { color: t.colors.risk },
    waiting: { color: t.colors.waitingInk },
    question: { ...t.type.bodyMedium, color: t.colors.ink },
    context: { ...t.type.caption, color: t.colors.ink2 },
    body: { ...t.type.callout, color: t.colors.ink },
    actions: { flexDirection: 'row', gap: t.space.xs, marginTop: t.space.xxs }
  })

export function cardQuestion(req: HeldRequest): string {
  if (req.kind === 'approval') return req.approval?.description?.split('\n')[0] || `Run a ${req.approval?.toolName || 'command'}?`
  if (req.kind === 'clarify') return req.clarify?.questions[0]?.question.split('\n')[0] ?? req.title
  return req.detail ? `${req.title}: ${req.detail.split('\n')[0]}` : req.title
}

export function CardButton({ label, onPress, primary = false, danger = false, disabled = false, hint }: { label: string; onPress: () => void; primary?: boolean; danger?: boolean; disabled?: boolean; hint?: string }) {
  const s = useThemedStyles(cardButtonStyles)
  const filled = primary && !danger
  // D6b: the pill press scale (transform only; none under reduce motion).
  const press = usePressScale()
  return (
    <Animated.View style={[s.scale, { transform: [{ scale: press.scale }] }]}>
      <Pressable
        onPress={onPress}
        onPressIn={disabled ? undefined : press.onPressIn}
        onPressOut={press.onPressOut}
        disabled={disabled}
        accessibilityRole="button"
        accessibilityLabel={hint ? `${label}, ${hint}` : label}
        accessibilityState={{ disabled }}
        style={({ pressed }) => [s.btn, filled ? s.filled : s.plain, disabled && s.off, pressed && s.pressed]}
      >
        <Text numberOfLines={2} style={[s.label, filled ? s.labelFilled : danger ? s.labelDanger : s.labelPlain]}>
          {label}
        </Text>
        {hint ? <Text style={[s.hint, filled && s.labelFilled]}>{hint}</Text> : null}
      </Pressable>
    </Animated.View>
  )
}

const cardButtonStyles = (t: Theme) =>
  StyleSheet.create({
    scale: { flex: 1 },
    btn: { minHeight: t.size.primaryTap, borderRadius: t.radius.pill, alignItems: 'center', justifyContent: 'center', paddingHorizontal: t.space.sm, paddingVertical: t.space.xxs },
    filled: { backgroundColor: t.colors.primary },
    plain: { backgroundColor: t.colors.secondary },
    off: { opacity: 0.45 },
    pressed: { opacity: 0.8 },
    label: { ...t.type.bodyMedium, textAlign: 'center' },
    labelFilled: { color: t.colors.onPrimary },
    labelPlain: { color: t.colors.onSecondary },
    labelDanger: { color: t.colors.risk },
    hint: { ...t.type.caption, color: t.colors.ink2 }
  })
