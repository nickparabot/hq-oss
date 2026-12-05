/**
 * Runtime permissions in context (AC-78): asked when the user first uses the feature, each with a
 * one-line purpose. When Android says no (and won't ask again), a fix card offers "Open settings".
 */
import { Linking, StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native'

import { PillButton } from './buttons'
import { Enter } from './enter'
import { Icon, type IconName } from './icon'
import { useThemedStyles, type Theme } from './theme'

export type PermissionKind = 'camera' | 'microphone'

/** One-line purposes; the same wording as the system prompt strings in app.config.ts. */
export const PURPOSE: Record<PermissionKind, string> = {
  camera: 'HQ uses the camera to scan pairing codes and to take photos you attach to a chat.',
  microphone: 'HQ uses the microphone only while you dictate a message. The recording goes to your backend to be transcribed.'
}

export class PermissionNeeded extends Error {
  readonly kind: PermissionKind
  readonly canAskAgain: boolean
  constructor(kind: PermissionKind, canAskAgain: boolean) {
    super(`${kind} permission not granted`)
    this.name = 'PermissionNeeded'
    this.kind = kind
    this.canAskAgain = canAskAgain
  }
}

export function PermissionCard({ kind, canAskAgain, onAsk, onClose }: { kind: PermissionKind; canAskAgain: boolean; onAsk?: () => void; onClose: () => void }) {
  const what = kind === 'camera' ? 'Camera' : 'Microphone'
  return (
    <AskCard
      icon={kind === 'camera' ? 'camera' : 'mic'}
      title={`${what} access is off for HQ`}
      body={PURPOSE[kind]}
      role="alert"
      testID={`permission-${kind}`}
      later={{ title: 'Not now', onPress: onClose }}
      primary={
        canAskAgain && onAsk
          ? { title: 'Allow', accessibilityLabel: `Allow ${what.toLowerCase()}`, onPress: onAsk }
          : { title: 'Open settings', onPress: () => void Linking.openSettings() }
      }
    />
  )
}

/**
 * The in-context ask (permission and notify cards, D6b): a flat surface card with a small icon
 * badge, a title, the one-line purpose, and two pills (Not now, then the one primary). It enters
 * on the motion tokens. Accents stay small (README §5.1): the amber is the dot on the badge only.
 */
export function AskCard({
  icon,
  title,
  body,
  role,
  testID,
  later,
  primary,
  style
}: {
  icon: IconName
  title: string
  body: string
  role?: 'alert'
  testID?: string
  later: { title: string; onPress: () => void }
  primary: { title: string; accessibilityLabel?: string; onPress: () => void }
  style?: StyleProp<ViewStyle>
}) {
  const st = useThemedStyles(styles)
  return (
    <Enter style={[st.wrap, style]}>
      <View style={st.card} accessibilityRole={role} testID={testID}>
        <View style={st.head}>
          <View style={st.badge}>
            <Icon name={icon} color="ink" />
            <View style={st.dot} />
          </View>
          <Text style={st.title}>{title}</Text>
        </View>
        <Text style={st.body}>{body}</Text>
        <View style={st.row}>
          <PillButton title={later.title} kind="secondary" compact inline onPress={later.onPress} />
          <PillButton title={primary.title} accessibilityLabel={primary.accessibilityLabel} compact inline onPress={primary.onPress} />
        </View>
      </View>
    </Enter>
  )
}

const styles = (t: Theme) =>
  StyleSheet.create({
    wrap: { marginHorizontal: t.space.sm, marginBottom: t.space.xs },
    card: { backgroundColor: t.colors.surface, borderRadius: t.radius.card, padding: t.space.md, gap: t.space.xs },
    head: { flexDirection: 'row', alignItems: 'center', gap: t.space.sm },
    badge: { width: t.size.iconButton, height: t.size.iconButton, borderRadius: t.radius.circle(t.size.iconButton), backgroundColor: t.colors.canvas, alignItems: 'center', justifyContent: 'center' },
    dot: { position: 'absolute', top: t.space.xxs, right: t.space.xxs, width: t.space.xs, height: t.space.xs, borderRadius: t.radius.circle(t.space.xs), backgroundColor: t.colors.waiting },
    title: { ...t.type.bodyMedium, color: t.colors.ink, flex: 1 },
    body: { ...t.type.callout, color: t.colors.ink2 },
    row: { flexDirection: 'row', justifyContent: 'flex-end', gap: t.space.xs, marginTop: t.space.xxs }
  })
