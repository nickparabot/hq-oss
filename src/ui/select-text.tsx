/**
 * D7c "Select text" (Kuda 2026-11-02: "highlighting responses only works one line at a time"). The
 * chat renders each Markdown block as its own selectable Text (A3.2), and Android can't extend a
 * selection across sibling Text views. This reader is the Telegram / WhatsApp answer: one message,
 * full screen, as ONE selectable text surface, so a selection can run across paragraphs, lists and
 * code.
 *
 * Why one nested `<Text selectable>` and not a read-only TextInput: on Android a nested Text tree is
 * flattened into a single TextView (child Texts become spans), and `selectable` turns on the
 * platform's own selection handles and its Copy / Share / Select all menu across the whole view.
 * A TextInput with `editable={false}` is not focusable on Android, so it can't start a selection at
 * all. Code keeps the mono face as a span inside the same view.
 *
 * The content is the plain-text rendering of the Markdown (src/ui/markdown-plain.ts); a user's own
 * message is already plain. SR-MC-1: MEDIA: tags and their paths are stripped before anything is
 * shown or copied. "Copy all" copies exactly what is shown (with its own toast: the chat's is under this window). System back closes it (Modal
 * onRequestClose), and like every Modal it is gone while the app lock covers the app (Anton A8 B-1).
 */
import { useCallback, useMemo, useState } from 'react'
import { Modal, ScrollView, StyleSheet, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { stripMediaTags } from '../media/tags'
import { FloatingHeader, useFloatingHeaderInset } from './buttons'
import { copyText } from './clipboard'
import { useLockCovered } from './lock-context'
import { markdownSegments, type PlainSegment } from './markdown-plain'
import { useThemedStyles, type Theme } from './theme'
import { Toast } from './toast'

export interface SelectTextTarget {
  text: string
  /** An agent reply (Markdown, flattened) or the user's own message (plain already). */
  markdown: boolean
}

/** What the reader shows: media tags stripped, Markdown flattened. */
export function selectTextSegments(target: SelectTextTarget): PlainSegment[] {
  const clean = stripMediaTags(target.text)
  return target.markdown ? markdownSegments(clean) : clean.trim() ? [{ text: clean.trim() }] : []
}

export function SelectTextReader({ target, onClose }: { target: SelectTextTarget | null; onClose: () => void }) {
  const s = useThemedStyles(styles)
  const top = useFloatingHeaderInset()
  const bottom = useSafeAreaInsets().bottom
  const covered = useLockCovered()
  const segments = useMemo(() => (target ? selectTextSegments(target) : []), [target])
  const plain = segments.map((x) => x.text).join('')
  // The chat's own toast sits under this Modal's window, so the reader shows its own.
  const [snack, setSnack] = useState('')
  const hide = useCallback(() => setSnack(''), [])
  const copyAll = () => void copyText(plain, () => setSnack('Copied')).catch(() => setSnack("Couldn't copy"))
  return (
    <Modal visible={!!target && !covered} animationType="slide" onRequestClose={onClose} statusBarTranslucent navigationBarTranslucent testID="select-text-modal">
      <View style={s.screen}>
        <ScrollView contentContainerStyle={[s.body, { paddingTop: top, paddingBottom: bottom + s.body.paddingHorizontal }]} testID="select-text-scroll">
          <Text selectable style={s.text} accessibilityLabel={`Message text. ${plain}`} accessibilityHint="Long-press to select. Drag the handles to select across paragraphs." testID="select-text-body">
            {segments.map((x, i) =>
              x.mono ? (
                <Text key={i} style={s.mono}>
                  {x.text}
                </Text>
              ) : (
                x.text
              )
            )}
          </Text>
        </ScrollView>
        <FloatingHeader
          leading="close"
          onLeading={onClose}
          title="Select text"
          actions={[{ icon: 'copy', accessibilityLabel: 'Copy all', onPress: copyAll, testID: 'select-text-copy' }]}
        />
        <View style={[s.toastZone, { bottom }]} pointerEvents="box-none">
          <Toast text={snack} onHide={hide} />
        </View>
      </View>
    </Modal>
  )
}

const styles = (t: Theme) =>
  StyleSheet.create({
    screen: { flex: 1, backgroundColor: t.colors.canvas },
    body: { paddingHorizontal: t.space.screen },
    text: { ...t.type.body, color: t.colors.ink },
    mono: { fontFamily: t.type.mono.fontFamily },
    toastZone: { position: 'absolute', left: 0, right: 0, height: 0 }
  })
