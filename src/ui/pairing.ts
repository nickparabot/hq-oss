/**
 * Shared look for the pairing screens (slice D6a): a FloatingHeader over the canvas, a display
 * title, a lede, pill fields and pill buttons. Styles only; every behaviour stays in the screens.
 */
import { StyleSheet } from 'react-native'

import type { Theme } from './theme'

export const pairStyles = (t: Theme) =>
  StyleSheet.create({
    screen: { flex: 1, backgroundColor: t.colors.canvas },
    content: { paddingHorizontal: t.space.screen, gap: t.space.md, paddingBottom: t.space.xxl },
    title: { ...t.type.display, color: t.colors.ink },
    lede: { ...t.type.body, color: t.colors.ink2 },
    mono: t.type.mono,
    label: { ...t.type.captionMedium, color: t.colors.ink2, marginBottom: -t.space.xs },
    field: { minHeight: t.size.primaryTap, borderRadius: t.radius.pill, paddingHorizontal: t.space.screen, backgroundColor: t.colors.surface, color: t.colors.ink, ...t.type.body },
    fieldMono: { ...t.type.mono, minHeight: t.size.primaryTap },
    group: { gap: t.space.sm },
    note: { ...t.type.callout, color: t.colors.ink2 }
  })
