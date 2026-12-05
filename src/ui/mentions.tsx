/**
 * B1 @mentions: the picker above the composer and the chip under the user's bubble (HQ v2 chats
 * spec Part B.1). Mobile-first: one row per agent, a full tap target, the backend on every row so
 * two agents with the same name are never confused.
 *
 * The rules (what a pick means, what the note says) live in src/chat/mentions.ts; nothing here
 * sends anything.
 */
import { Pressable, StyleSheet, Text, View } from 'react-native'

import type { MentionCandidate, MentionChip } from '../chat/mentions'
import { useThemedStyles, type Theme } from './theme'

export function MentionPicker({ rows, onPick }: { rows: MentionCandidate[]; onPick: (c: MentionCandidate) => void }) {
  const s = useThemedStyles(styles)
  if (!rows.length) return null
  // Group heads are computed up front: a render must not mutate a variable as it maps.
  const grouped = rows.map((c, i) => ({ c, head: i === 0 || rows[i - 1].backendId !== c.backendId }))
  return (
    <View style={s.picker} testID="mention-picker">
      {grouped.map(({ c, head }) => {
        return (
          <View key={`${c.backendId}:${c.profile}`}>
            {head ? (
              <Text style={s.group} accessibilityRole="header">
                {c.current ? `${c.backendName} · this chat` : c.backendName}
              </Text>
            ) : null}
            <Pressable
              onPress={() => onPick(c)}
              accessibilityRole="button"
              accessibilityLabel={`${c.title}, agent profile ${c.profile}, on ${c.backendName}`}
              style={({ pressed }) => [s.row, pressed && s.pressed]}
              testID={`mention-${c.backendId}-${c.profile}`}
            >
              <Text style={s.handle}>@{c.handle}</Text>
              <Text style={s.who} numberOfLines={1}>
                {c.title}
                {c.title !== c.profile ? ` · ${c.profile}` : ''}
              </Text>
              {c.current ? null : (
                <View style={s.badge}>
                  <Text style={s.badgeText}>{c.backendName}</Text>
                </View>
              )}
            </Pressable>
          </View>
        )
      })}
    </View>
  )
}

/** "Mentioned: Linus · agentbox" — what was named, never the raw note (spec B.1). */
export function MentionedChip({ mentions }: { mentions: MentionChip[] }) {
  const s = useThemedStyles(styles)
  if (!mentions.length) return null
  const text = `Mentioned: ${mentions.map((m) => `${m.title} · ${m.backendName}`).join(', ')}`
  return (
    <Text style={s.chip} accessibilityLabel={`Mentioned: ${mentions.map((m) => `${m.title} on ${m.backendName}`).join(', ')}`} numberOfLines={2} testID="mentioned-chip">
      {text}
    </Text>
  )
}

const styles = (t: Theme) =>
  StyleSheet.create({
    picker: { borderRadius: t.radius.inner, marginHorizontal: t.space.sm, marginBottom: t.space.xs, maxHeight: 280, overflow: 'hidden', backgroundColor: t.colors.surface },
    group: { ...t.type.caption, color: t.colors.ink2, paddingHorizontal: t.space.sm, paddingTop: t.space.xs },
    row: { minHeight: t.size.tap, flexDirection: 'row', alignItems: 'center', gap: t.space.sm, paddingHorizontal: t.space.sm },
    pressed: { opacity: 0.6 },
    handle: { ...t.type.bodyMedium, color: t.colors.ink },
    who: { ...t.type.callout, color: t.colors.ink2, flex: 1, minWidth: 0 },
    badge: { borderRadius: t.radius.pill, backgroundColor: t.colors.secondary, paddingHorizontal: t.space.xs, paddingVertical: 2 },
    badgeText: { ...t.type.caption, color: t.colors.onSecondary },
    chip: { ...t.type.caption, color: t.colors.ink2, alignSelf: 'flex-end', paddingRight: t.space.xxs }
  })
