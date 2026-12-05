/**
 * Board pieces (slice D5; mockup 04): the card on the surface tone, the Stuck card, the By assignee
 * group header and the loading skeleton. No borders and no dividers: cards are flat surface-tone
 * blocks separated by whitespace (README §5.4).
 *
 *   (dot) Needs your input · 2 d                <- status line in words; amber only for needs input
 *   Pick the Paystack payout schedule           <- title, 2 lines max
 *   (face) Warren · Finance            t_8c1f   <- assignee face, name · department, task id
 */
import { Pressable, StyleSheet, Text, View } from 'react-native'

import { AgentAvatar } from '../ui/agent-avatar'
import { agentIdentity } from '../ui/agent-identity'
import { useThemedStyles, type Theme } from '../ui/theme'
import { age, type CardSummary, type StuckItem } from './board'
import { statusLine, statusText, type LineTone } from './segments'

export function agentName(profile: string): string {
  return agentIdentity(profile).name
}

/** "Warren · Finance"; "research-bot"; "Unassigned". */
export function assigneeText(profile: string): string {
  if (!profile) return 'Unassigned'
  const id = agentIdentity(profile)
  return id.role ? `${id.name} · ${id.role}` : id.name
}

function toneStyle(s: ReturnType<typeof styles>, tone: LineTone) {
  return tone === 'waiting'
    ? { dot: s.dotWaiting, text: s.lineWaiting }
    : tone === 'risk'
      ? { dot: s.dotRisk, text: s.lineRisk }
      : tone === 'ok'
        ? { dot: s.dotOk, text: s.line }
        : { dot: s.dotQuiet, text: s.line }
}

function Footer({ profile, id }: { profile: string; id: string }) {
  const s = useThemedStyles(styles)
  return (
    <View style={s.footer}>
      {profile ? <AgentAvatar profile={profile} size={20} decorative /> : null}
      <Text style={s.who} numberOfLines={1}>
        {assigneeText(profile)}
      </Text>
      <Text style={s.id} numberOfLines={1}>
        {id}
      </Text>
    </View>
  )
}

export function BoardCard({ card, now, onPress }: { card: CardSummary; now: number; onPress: () => void }) {
  const s = useThemedStyles(styles)
  const line = statusLine(card, now, agentName)
  const tone = toneStyle(s, line.tone)
  const text = statusText(line)
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={`${card.title}. ${text}. ${card.assignee ? assigneeText(card.assignee) : 'Unassigned'}. ${card.id}`}
      testID={`card-${card.id}`}
      style={({ pressed }) => [s.card, pressed && s.pressed]}
    >
      <View style={s.lineRow}>
        <View style={[s.dot, tone.dot]} />
        <Text style={tone.text} numberOfLines={1}>
          {text}
        </Text>
      </View>
      <Text style={s.title} numberOfLines={2}>
        {card.title}
      </Text>
      <Footer profile={card.assignee} id={card.id} />
    </Pressable>
  )
}

export function StuckCard({ item, now, onPress }: { item: StuckItem; now: number; onPress: () => void }) {
  const s = useThemedStyles(styles)
  const tone = toneStyle(s, item.why === 'parent' ? 'quiet' : item.card.blockKind === 'needs_input' ? 'waiting' : 'risk')
  const since = age(item.since, now)
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={`${item.card.title}. ${item.label} for ${since}${item.parent ? `. Waiting on ${item.parent.title}` : ''}`}
      testID={`stuck-${item.card.id}`}
      style={({ pressed }) => [s.card, pressed && s.pressed]}
    >
      <View style={s.lineRow}>
        <View style={[s.dot, tone.dot]} />
        <Text style={tone.text} numberOfLines={1}>
          {item.label} · {since}
        </Text>
      </View>
      <Text style={s.title} numberOfLines={2}>
        {item.card.title}
      </Text>
      {item.parent ? (
        <Text style={s.parent} numberOfLines={1}>
          Waiting on: {item.parent.title}
        </Text>
      ) : null}
      <Footer profile={item.card.assignee} id={item.card.id} />
    </Pressable>
  )
}

export function BoardSkeleton() {
  const s = useThemedStyles(styles)
  return (
    <View style={s.skeleton} accessible accessibilityLabel="Loading the board">
      {[0, 1, 2, 3].map((i) => (
        <View key={i} style={[s.card, s.skeletonCard]}>
          <View style={[s.bar, { width: `${30 + ((i * 17) % 25)}%` }]} />
          <View style={[s.bar, s.barTall, { width: `${60 + ((i * 13) % 30)}%` }]} />
          <View style={[s.bar, { width: `${40 + ((i * 11) % 20)}%` }]} />
        </View>
      ))}
    </View>
  )
}

const styles = (t: Theme) =>
  StyleSheet.create({
    card: {
      minHeight: t.size.primaryTap,
      backgroundColor: t.colors.surface,
      borderRadius: t.radius.card,
      paddingHorizontal: t.space.screen,
      paddingVertical: t.space.md,
      gap: t.space.xs
    },
    pressed: { opacity: 0.8 },
    lineRow: { flexDirection: 'row', alignItems: 'center', gap: t.space.xs },
    dot: { width: 6, height: 6, borderRadius: 3 },
    dotWaiting: { backgroundColor: t.colors.waiting },
    dotRisk: { backgroundColor: t.colors.risk },
    dotOk: { backgroundColor: t.colors.ok },
    dotQuiet: { backgroundColor: t.colors.ink3 },
    line: { ...t.type.captionMedium, color: t.colors.ink2, flexShrink: 1 },
    lineWaiting: {
      ...t.type.captionMedium,
      color: t.colors.waitingInk,
      flexShrink: 1
    },
    lineRisk: { ...t.type.captionMedium, color: t.colors.risk, flexShrink: 1 },
    title: { ...t.type.bodyMedium, color: t.colors.ink },
    parent: { ...t.type.callout, color: t.colors.ink2 },
    footer: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: t.space.xs,
      marginTop: t.space.xxs
    },
    who: { ...t.type.callout, color: t.colors.ink2, flex: 1 },
    id: { ...t.type.caption, color: t.colors.ink3 },
    skeleton: { gap: t.space.sm, paddingTop: t.space.xs },
    skeletonCard: { gap: t.space.sm },
    bar: { height: 12, borderRadius: 6, backgroundColor: t.colors.secondary },
    barTall: { height: 16 }
  })
