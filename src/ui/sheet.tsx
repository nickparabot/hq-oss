/**
 * Small interaction primitives for chat: external links (domain first, AC-16/L-16), a bottom
 * sheet (system back closes it first, AC-76). The toast (was Snackbar) lives in ./toast.
 */
import { useEffect, useState, type ReactNode } from 'react'
import { Animated, Linking, Modal, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View, type NativeScrollEvent, type NativeSyntheticEvent } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { IconCircle } from './buttons'
import { showDialog } from './dialog-store'
import { CanvasFade } from './fade'
import { Icon } from './icon'
import { useLockCovered } from './lock-context'
import { animateTo, shouldAnimate } from './motion'
import { useSecureSurface } from './secure-surface'
import { space, useReduceMotion, useTheme, useThemedStyles, type Theme } from './theme'

/**
 * The host shown before opening a link, or null when the phone won't open it (Security A3 B-2).
 *
 * A strict parser of our own, not `new URL()`: React Native's URL is regex-based (not WHATWG)
 * and disagrees with the browser on exactly the tricky cases. Rules:
 *  - only http(s) and mailto;
 *  - refused: any userinfo (`https://accounts.google.com:443@evil.example`), backslashes,
 *    whitespace or control characters, and non-ASCII hosts (IDN homographs; punycode xn-- is
 *    fine and shown as is);
 *  - the title is the exact host the browser will open, lowercased; mailto shows the address.
 */
export function linkTarget(url: string): { host: string; url: string } | null {
  const trimmed = url.trim()
  if (!trimmed || /[\\\s]/.test(trimmed) || hasControlOrNonAscii(trimmed, false)) return null
  const mail = /^mailto:([^?#]+)(?:\?[^#]*)?$/i.exec(trimmed)
  if (mail) {
    const to = decodeSafe(mail[1])
    // One plain address: no display names, no extra recipients.
    if (!/^[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(to)) return null
    return { host: to.toLowerCase(), url: trimmed }
  }
  const m = /^(https?):\/\/([^/?#]*)([/?#].*)?$/i.exec(trimmed)
  if (!m) return null
  const authority = m[2]
  if (!authority || authority.includes('@') || hasControlOrNonAscii(authority, true)) return null
  const hp = /^(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*\.?)(?::(\d{1,5}))?$/.exec(authority)
  if (!hp) return null
  if (hp[2] && Number(hp[2]) > 65535) return null
  return { host: hp[1].toLowerCase(), url: trimmed }
}

/** Control characters anywhere; with `asciiOnly`, anything outside printable ASCII too. */
function hasControlOrNonAscii(s: string, asciiOnly: boolean): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c < 0x20 || c === 0x7f || (c >= 0x80 && c < 0xa0) || c === 0x2028 || c === 0x2029) return true
    if (asciiOnly && c > 0x7e) return true
  }
  return false
}

function decodeSafe(s: string): string {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

export function openExternal(url: string): void {
  const target = linkTarget(url)
  if (!target) {
    showDialog("Can't open this link", 'HQ only opens web and email links.')
    return
  }
  // An in-app dialog, not Alert.alert: the app lock hides it (Anton A8 B-1, src/ui/dialog.tsx).
  showDialog(target.host, `Open in your browser?\n\n${target.url}`, [
    { text: 'Cancel', style: 'cancel' },
    { text: 'Open', onPress: () => void Linking.openURL(target.url).catch(() => undefined) }
  ])
}

/**
 * Sheet v2 (README §5.6): a surface-tone sheet with a 32 dp top radius, a grab handle, a
 * left-aligned title and a close circle. It slides up with the ease-out curve (300 ms) and leaves
 * faster (75%); reduce motion skips both. System back (Android back / predictive back) closes it
 * first (AC-76). The scrim closes it too.
 *
 * D7c (Kuda 2026-11-02: "many profiles … get cut out of the viewport"): the sheet is capped at 85%
 * of the window, so the body scrolls. The grabber, the title and the optional `header` (a search
 * field) stay fixed; the bottom safe-area inset still applies below the scroller. A surface-tone
 * fade sits on the bottom edge only while there is more below. A body that fits doesn't scroll.
 * There is no drag-to-dismiss gesture on this sheet (back, the scrim and the close circle dismiss
 * it), so the scroller has no gesture to compete with. A body that brings its own virtualised list
 * (`scroll={false}`) gets a shrinkable box instead, so its list scrolls within the cap.
 */
export function Sheet({
  visible,
  onClose,
  title,
  children,
  showClose = true,
  header,
  scroll = true
}: {
  visible: boolean
  onClose: () => void
  title: string
  children: ReactNode
  /** The close circle next to the title. Back and the scrim always close. */
  showClose?: boolean
  /** Fixed content under the title that doesn't scroll away (a search field). */
  header?: ReactNode
  /** false when the body is its own FlatList / ScrollView (no nested same-axis scrollers). */
  scroll?: boolean
}) {
  const s = useThemedStyles(sheetStyles)
  const t = useTheme()
  const insets = useSafeAreaInsets()
  const { height: travel } = useWindowDimensions()
  const reduce = useReduceMotion()
  // Anton A8 B-1: a Modal is its own window above the activity, so the lock cover can't sit over
  // it. While the lock covers the app no sheet is visible (no exit animation: it goes at once);
  // it comes back after unlock.
  const covered = useLockCovered()
  const shown = visible && !covered
  // The body's scroll offset (D7c); a reopened sheet starts at the top.
  const [offset, setOffset] = useState(0)
  // Keep the Modal mounted while the exit animation runs (derived during render, not in an effect).
  const [prevShown, setPrevShown] = useState(shown)
  const [exiting, setExiting] = useState(false)
  if (shown !== prevShown) {
    setPrevShown(shown)
    setExiting(!shown && !covered && shouldAnimate(reduce))
    setOffset(0)
  }
  const [progress] = useState(() => new Animated.Value(0))
  useEffect(() => {
    if (shown) {
      const run = animateTo(progress, 1, t.motion.duration.base, reduce)
      return () => run?.stop()
    }
    if (exiting) {
      const run = animateTo(progress, 0, t.motion.exit(t.motion.duration.base), reduce, () => setExiting(false))
      return () => run?.stop()
    }
    progress.setValue(0)
    return undefined
  }, [shown, exiting, progress, reduce, t])
  const translateY = progress.interpolate({ inputRange: [0, 1], outputRange: [travel, 0] })
  // The body's box, its content and the scroll offset: scrolling and the fade only on overflow.
  const [box, setBox] = useState(0)
  const [content, setContent] = useState(0)
  const overflows = content > box + 1
  const moreBelow = overflows && content - (offset + box) > 1
  const onScroll = (e: NativeSyntheticEvent<NativeScrollEvent>) => setOffset(e.nativeEvent.contentOffset.y)
  return (
    // onRequestClose is Android's back button / predictive back: it closes the sheet only.
    <Modal visible={shown || exiting} transparent animationType="none" onRequestClose={onClose} statusBarTranslucent navigationBarTranslucent testID="sheet-modal">
      <Animated.View style={[StyleSheet.absoluteFill, { opacity: progress }]}>
        <Pressable style={s.scrim} onPress={onClose} accessibilityRole="button" accessibilityLabel="Close" />
      </Animated.View>
      <Animated.View style={[s.sheet, { paddingBottom: space.md + insets.bottom, transform: [{ translateY }] }]} accessibilityViewIsModal testID="sheet">
        <View style={s.grabber} />
        <View style={s.header}>
          <Text style={s.title} accessibilityRole="header">
            {title}
          </Text>
          {showClose ? <IconCircle icon="close" variant="secondary" accessibilityLabel="Close sheet" onPress={onClose} testID="sheet-close" /> : null}
        </View>
        {header}
        {scroll ? (
          <View style={s.bodyBox}>
            <ScrollView
              style={s.body}
              scrollEnabled={overflows}
              onLayout={(e) => setBox(e.nativeEvent.layout.height)}
              onContentSizeChange={(_w, h) => setContent(h)}
              onScroll={onScroll}
              scrollEventThrottle={32}
              keyboardShouldPersistTaps="handled"
              showsVerticalScrollIndicator={overflows}
              testID="sheet-scroll"
            >
              {children}
            </ScrollView>
            {moreBelow ? <CanvasFade edge="bottom" height={FADE} tone="surface" /> : null}
          </View>
        ) : (
          <View style={s.bodyBox}>{children}</View>
        )}
      </Animated.View>
    </Modal>
  )
}

const sheetStyles = (t: Theme) =>
  StyleSheet.create({
    scrim: { flex: 1, backgroundColor: t.colors.scrim },
    sheet: {
      position: 'absolute',
      left: 0,
      right: 0,
      bottom: 0,
      maxHeight: '85%',
      backgroundColor: t.colors.surface,
      borderTopLeftRadius: t.radius.sheet,
      borderTopRightRadius: t.radius.sheet,
      paddingHorizontal: t.space.screen,
      paddingTop: t.space.xs
    },
    grabber: { alignSelf: 'center', width: 36, height: 4, borderRadius: 2, backgroundColor: t.colors.ink3, opacity: 0.5, marginBottom: t.space.xs },
    header: { flexDirection: 'row', alignItems: 'center', gap: t.space.sm, minHeight: t.size.tap, marginBottom: t.space.xs },
    title: { ...t.type.title, color: t.colors.ink, flex: 1 },
    // Shrinks to the 85% cap; the ScrollView inside takes what is left after the fixed header.
    bodyBox: { flexShrink: 1, minHeight: 0 },
    body: { flexGrow: 0, flexShrink: 1 }
  })

/** The bottom fade's height: about one row's top half, so a cut row reads as "more below". */
const FADE = 32

/**
 * The high-risk confirm (R-A3-1, A-5): what will happen, in plain words, and a hold-to-confirm
 * button. Cancel, back and the scrim all cancel, and nothing is sent. The biometric comes after.
 */
export function HighRiskSheet({ title, effect, onConfirm, onCancel, holdMs = 1200 }: { title: string; effect: string; onConfirm: () => void; onCancel: () => void; holdMs?: number }) {
  const s = useThemedStyles(riskStyles)
  const [holding, setHolding] = useState(false)
  // AC-82 / SR-21 (R-SCR-1): a decision sheet is always FLAG_SECURE. The Modal (its own Android
  // window, which copies FLAG_SECURE from the activity when it is created) mounts only once the
  // flag is set. If it can't be set, the action is cancelled: nothing is sent.
  const secure = useSecureSurface()
  useEffect(() => {
    if (secure === 'failed') onCancel()
  }, [secure, onCancel])
  if (secure !== 'ready') return null
  return (
    <Sheet visible onClose={onCancel} title={title}>
      <Text style={s.effect} accessibilityRole="text">
        {effect}
      </Text>
      <Text style={s.then}>Then confirm with your fingerprint or face.</Text>
      <Pressable
        onPressIn={() => setHolding(true)}
        onPressOut={() => setHolding(false)}
        onLongPress={onConfirm}
        delayLongPress={holdMs}
        accessibilityRole="button"
        accessibilityLabel="Hold to confirm"
        accessibilityHint="Press and hold to confirm"
        accessibilityActions={[{ name: 'longpress', label: 'Confirm' }]}
        onAccessibilityAction={(e) => {
          if (e.nativeEvent.actionName === 'longpress') onConfirm()
        }}
        testID="high-risk-hold"
        style={[s.hold, holding && s.holding]}
      >
        <Text style={s.holdText}>{holding ? 'Keep holding…' : 'Hold to confirm'}</Text>
      </Pressable>
      <SheetRow label="Cancel" onPress={onCancel} />
    </Sheet>
  )
}

const riskStyles = (t: Theme) =>
  StyleSheet.create({
    effect: { ...t.type.body, color: t.colors.ink, marginBottom: t.space.sm },
    then: { ...t.type.callout, color: t.colors.ink2, marginBottom: t.space.sm },
    // No outline (README A5): a grey pill with the risk-tone label; amber tint while held.
    hold: { minHeight: t.size.primaryTap, borderRadius: t.radius.pill, alignItems: 'center', justifyContent: 'center', backgroundColor: t.colors.secondary, marginBottom: t.space.xxs },
    holding: { backgroundColor: t.colors.waitingTint },
    holdText: { ...t.type.bodyMedium, color: t.colors.risk }
  })

/** A tappable row inside a sheet: no dividers, a 56 dp target, a check when selected. */
export function SheetRow({
  label,
  detail,
  onPress,
  danger = false,
  selected = false,
  disabled = false
}: {
  label: string
  detail?: string
  onPress: () => void
  danger?: boolean
  selected?: boolean
  /** Shown but not actionable (D8: "Linus's automations (none)"). */
  disabled?: boolean
}) {
  const s = useThemedStyles(rowStyles)
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={detail ? `${label}, ${detail}` : label}
      accessibilityState={disabled ? { selected, disabled } : { selected }}
      style={({ pressed }) => [s.row, disabled && s.disabled, pressed && !disabled && s.pressed]}
    >
      <View style={s.text}>
        <Text style={[selected ? s.labelSelected : s.label, danger && s.danger]}>{label}</Text>
        {detail ? <Text style={s.detail}>{detail}</Text> : null}
      </View>
      {selected ? <Icon name="check" color="ink" /> : null}
    </Pressable>
  )
}

const rowStyles = (t: Theme) =>
  StyleSheet.create({
    row: { minHeight: t.size.primaryTap, flexDirection: 'row', alignItems: 'center', paddingHorizontal: t.space.sm, marginHorizontal: -t.space.sm, gap: t.space.sm, borderRadius: t.radius.inner },
    pressed: { backgroundColor: t.colors.secondary },
    disabled: { opacity: 0.45 },
    text: { flex: 1 },
    label: { ...t.type.body, color: t.colors.ink },
    labelSelected: { ...t.type.bodyMedium, color: t.colors.ink },
    danger: { color: t.colors.risk },
    detail: { ...t.type.callout, color: t.colors.ink2 }
  })
