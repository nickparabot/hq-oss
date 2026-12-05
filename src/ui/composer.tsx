/**
 * Composer extras for A5: the attachment tray (thumbnails you can remove before sending, AC-35;
 * upload progress over 1 MB and Retry on failure, AC-38), the dictation button (hold to talk or
 * tap to toggle, AC-31) and the one-tap Stop for read-aloud (AC-32). Tap targets ≥ 48 dp.
 */
import { ActivityIndicator, Image, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'

import { needsProgress, sizeLabel, type Attachment } from '../attachments/attachments'
import type { DictationState } from '../voice'
import { Icon } from './icon'
import { useThemedStyles, type Theme } from './theme'

function kindLabel(a: Attachment): string {
  return a.kind === 'image' ? 'Image' : a.kind === 'pdf' ? 'PDF' : 'File'
}

export function AttachmentTray({ items, onRemove, disabled }: { items: Attachment[]; onRemove: (id: string) => void; disabled?: boolean }) {
  const s = useThemedStyles(makeStyles)
  if (!items.length) return null
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={s.tray} testID="attachment-tray">
      {items.map((a) => {
        const uploading = a.status === 'uploading'
        const failed = a.status === 'failed'
        return (
          <View key={a.id} style={[s.chip, failed && s.chipFailed]} accessible accessibilityLabel={`${kindLabel(a)} ${a.name}, ${sizeLabel(a.size)}${uploading ? ', uploading' : ''}${failed ? `, failed: ${a.error ?? ''}` : ''}`}>
            {a.kind === 'image' ? (
              <Image source={{ uri: a.uri }} style={s.thumb} accessibilityIgnoresInvertColors />
            ) : (
              <View style={[s.thumb, s.icon]}>
                <Icon name={a.kind === 'pdf' ? 'file' : 'paperclip'} size="lg" color="ink2" />
              </View>
            )}
            <View style={s.chipText}>
              <Text style={s.name} numberOfLines={1}>
                {a.name}
              </Text>
              <Text style={[s.meta, failed && s.failed]} numberOfLines={2}>
                {failed ? a.error || 'Upload failed' : uploading ? `Uploading · ${sizeLabel(a.size)}` : `${kindLabel(a)} · ${sizeLabel(a.size)}`}
              </Text>
              {uploading && needsProgress(a) ? (
                <View style={s.bar} accessibilityRole="progressbar" accessibilityLabel={`Uploading ${a.name}`}>
                  <View style={s.barFill} />
                </View>
              ) : null}
            </View>
            {uploading ? (
              <ActivityIndicator style={s.remove} color={s.spinner.color} />
            ) : (
              <Pressable onPress={() => onRemove(a.id)} disabled={disabled} accessibilityRole="button" accessibilityLabel={`Remove ${a.name}`} style={s.remove} hitSlop={4}>
                <Icon name="close" color="ink2" />
              </Pressable>
            )}
          </View>
        )
      })}
    </ScrollView>
  )
}

function clock(ms: number): string {
  const sec = Math.floor(ms / 1000)
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`
}

/** While recording: elapsed time, Cancel and Done. Large, obvious, one row. */
export function RecordingBar({ state, elapsedMs, onStop, onCancel }: { state: DictationState; elapsedMs: number; onStop: () => void; onCancel: () => void }) {
  const s = useThemedStyles(makeStyles)
  if (state === 'idle') return null
  return (
    <View style={s.recording} accessibilityRole="alert" accessibilityLiveRegion="polite" testID="recording-bar">
      {state === 'recording' ? (
        <>
          <View style={s.dot} />
          <Text style={s.listening}>Listening · {clock(elapsedMs)}</Text>
          <Pressable onPress={onCancel} accessibilityRole="button" accessibilityLabel="Cancel dictation" style={({ pressed }) => [s.small, s.smallPlain, pressed && s.pressed]}>
            <Text style={s.smallPlainText}>Cancel</Text>
          </Pressable>
          <Pressable onPress={onStop} accessibilityRole="button" accessibilityLabel="Done, transcribe" style={({ pressed }) => [s.small, s.smallPrimary, pressed && s.pressed]}>
            <Text style={s.smallPrimaryText}>Done</Text>
          </Pressable>
        </>
      ) : (
        <>
          <ActivityIndicator color={s.spinner.color} />
          <Text style={s.transcribing}>Transcribing on your backend…</Text>
        </>
      )}
    </View>
  )
}

/** AC-32: Stop is always one tap while a reply is being read. */
export function SpeakingPill({ loading, onStop }: { loading: boolean; onStop: () => void }) {
  const s = useThemedStyles(makeStyles)
  return (
    <Pressable onPress={onStop} accessibilityRole="button" accessibilityLabel="Stop reading aloud" style={({ pressed }) => [s.pill, pressed && s.pressed]} testID="stop-speaking">
      {loading ? <ActivityIndicator size="small" color={s.pillText.color} /> : <Icon name="volume" size="sm" color="ink" />}
      <Text style={s.pillText}>{loading ? 'Preparing audio · Stop' : 'Reading aloud · Stop'}</Text>
    </Pressable>
  )
}

// D6b: HQ quiet. Surface fills, no outlines; the risk tone only for the live recording dot.
const makeStyles = (t: Theme) =>
  StyleSheet.create({
    tray: { gap: t.space.xs, paddingBottom: 2 },
    chip: { flexDirection: 'row', alignItems: 'center', gap: t.space.xs, borderRadius: t.radius.inner, padding: t.space.xxs, width: 240, backgroundColor: t.colors.surface },
    chipFailed: { backgroundColor: t.colors.riskTint },
    chipText: { flex: 1, minWidth: 0, gap: 2 },
    name: { ...t.type.calloutMedium, color: t.colors.ink },
    meta: { ...t.type.caption, color: t.colors.ink2 },
    failed: { color: t.colors.risk },
    thumb: { width: t.size.tap, height: t.size.tap, borderRadius: t.radius.inner },
    icon: { alignItems: 'center', justifyContent: 'center', backgroundColor: t.colors.canvas },
    remove: { width: t.size.tap, height: t.size.tap, alignItems: 'center', justifyContent: 'center' },
    spinner: { color: t.colors.ink2 },
    bar: { height: 4, borderRadius: 2, overflow: 'hidden', marginTop: 2, backgroundColor: t.colors.secondary },
    barFill: { width: '60%', height: 4, borderRadius: 2, backgroundColor: t.colors.primary },
    recording: { flexDirection: 'row', alignItems: 'center', gap: t.space.sm, borderRadius: t.radius.card, paddingHorizontal: t.space.sm, paddingVertical: t.space.xxs, minHeight: t.size.primaryTap + t.space.xxs, backgroundColor: t.colors.surface },
    dot: { width: 12, height: 12, borderRadius: 6, backgroundColor: t.colors.risk },
    listening: { ...t.type.bodyMedium, color: t.colors.ink, flex: 1 },
    transcribing: { ...t.type.callout, color: t.colors.ink2, flex: 1 },
    small: { minHeight: t.size.tap, minWidth: 80, borderRadius: t.radius.pill, alignItems: 'center', justifyContent: 'center', paddingHorizontal: t.space.md },
    smallPlain: { backgroundColor: t.colors.secondary },
    smallPlainText: { ...t.type.calloutMedium, color: t.colors.onSecondary },
    smallPrimary: { backgroundColor: t.colors.primary },
    smallPrimaryText: { ...t.type.calloutMedium, color: t.colors.onPrimary },
    pressed: { opacity: 0.8 },
    pill: { alignSelf: 'center', flexDirection: 'row', alignItems: 'center', gap: t.space.xs, minHeight: t.size.tap, borderRadius: t.radius.pill, paddingHorizontal: t.space.md, marginBottom: t.space.xxs, backgroundColor: t.colors.secondary },
    pillText: { ...t.type.calloutMedium, color: t.colors.ink }
  })
