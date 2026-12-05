/**
 * One brief (A8, AC-54, AC-55; redesign slice D5, mockup 05). Route: /brief/<backendId>/<briefId>.
 *
 *   (<)                                          <- floating back circle
 *   (face) Nick                                  <- byline: author face, name,
 *          Chief of staff · 08:02                   department and time
 *   Two blockers on Sales, one merge             <- headline (display)
 *   Daily brief · Sunday 1 November · 3 min read
 *   Decisions in this brief                      <- decision chips, when the brief has any
 *   body                                         <- native Markdown, reader type scale
 *              ( (o) Reply to Nick )             <- floating capsule: opens a chat with the author
 *
 * Native Markdown only (SR-25): no HTML or JS, remote images are never fetched, and an external
 * link shows its domain before it opens. Opening marks the brief read on this phone. Offline, the
 * cached copy (encrypted, last 30) opens with its age.
 *
 * `hq-decision:<item_ref>` refs render as decision chips, resolved against the backend's live open
 * items: open → the normal decision flow (nothing is answered here), gone → "Already decided",
 * unreachable → "Can't check while offline". An open chip also shows what the item really is
 * (the Inbox's kind, "High risk" for T1, and a Kanban card's own title), from the backend, beside
 * the brief's link text (Anton A8 N-6).
 *
 * Reply is a link to the existing chat route (a new chat with the author's profile); it adds no API.
 */
import { Stack, router, useLocalSearchParams } from 'expo-router'
import type { Href } from 'expo-router'
import { useEffect, useMemo, useState } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context'

import { backendStore, clientFor } from '../../../src/backends'
import type { BackendRecord } from '../../../src/backends/store'
import { briefDateLine, clockTime } from '../../../src/ops/brief-reader'
import { decisionLabels, decisionRefOf, decisionRefs, linkDecisions, resolveChip, type Brief, type ChipState, type OpenItem } from '../../../src/ops/briefs'
import { briefBook, openItems } from '../../../src/ops/store'
import { Notice, useNow, usePalette } from '../../../src/ui'
import { AgentAvatar } from '../../../src/ui/agent-avatar'
import { agentIdentity } from '../../../src/ui/agent-identity'
import { FloatingHeader, useFloatingHeaderInset } from '../../../src/ui/buttons'
import { CanvasFade } from '../../../src/ui/fade'
import { Icon } from '../../../src/ui/icon'
import { SectionHeader } from '../../../src/ui/lists'
import { clearOfZone } from '../../../src/ui/nav-capsule'
import { Markdown } from '../../../src/ui/markdown'
import { copyText } from '../../../src/ui/clipboard'
import { openExternal } from '../../../src/ui/sheet'
import { size, space, useThemedStyles, type Theme } from '../../../src/ui/theme'

const back = () => router.back()

export default function BriefScreen() {
  const s = useThemedStyles(styles)
  const p = usePalette()
  const now = useNow()
  const top = useFloatingHeaderInset()
  const bottom = useSafeAreaInsets().bottom
  const { backend, id } = useLocalSearchParams<{ backend: string; id: string }>()
  const [record, setRecord] = useState<BackendRecord | null | undefined>(undefined)
  const [brief, setBrief] = useState<{ brief: Brief; stale: boolean } | null | undefined>(undefined)
  const [open, setOpen] = useState<OpenItem[] | null | undefined>(undefined)

  useEffect(() => {
    let live = true
    void (async () => {
      const r = (await backendStore.get(String(backend))) ?? null
      if (!live) return
      setRecord(r)
      if (!r) return
      const b = await briefBook.open(r.id, String(id), clientFor(r)).catch(() => null)
      if (!live) return
      setBrief(b)
      if (b) void briefBook.markRead(r.id, b.brief.id).catch(() => undefined)
      if (b && decisionRefs(b.brief.body).length) setOpen(await openItems(r))
    })()
    return () => {
      live = false
    }
  }, [backend, id])

  const refs = useMemo(() => (brief ? decisionRefs(brief.brief.body) : []), [brief])
  const labels = useMemo(() => (brief ? decisionLabels(brief.brief.body) : new Map<string, string>()), [brief])
  const chips = useMemo(() => (record && open !== undefined ? refs.map((ref) => ({ ref, chip: resolveChip(record.id, ref, open) })) : []), [record, open, refs])
  const text = useMemo(() => (brief ? linkDecisions(brief.brief.body) : ''), [brief])

  // resolveChip builds the route from regex-validated segments (`/decision/<backend>/kanban:<board>:<task>`
  // or `/e/<backend>/<eventId>`), so the string is a real route; typed routes cannot prove it.
  const openChip = (chip: ChipState) => {
    if (chip.state === 'open') router.push(chip.route as Href)
  }

  const onLink = (url: string) => {
    const ref = decisionRefOf(url)
    if (ref === null) return openExternal(url)
    const chip = record && open !== undefined ? resolveChip(record.id, ref, open) : null
    if (chip) openChip(chip)
  }

  if (record === null || brief === null) {
    return (
      <SafeAreaView style={s.screen} edges={['left', 'right']}>
        <Stack.Screen options={{ title: 'Brief', headerShown: false }} />
        <FloatingHeader leading="back" onLeading={back} title="Brief" />
        <View style={[s.margins, { paddingTop: top }]}>
          <Notice tone="error">{record === null ? 'That backend is not paired on this phone.' : "This brief isn't cached and the backend can't be reached."}</Notice>
        </View>
      </SafeAreaView>
    )
  }
  if (!brief || !record) return <View style={s.screen} />
  const b = brief.brief
  const author = agentIdentity(b.profile)
  return (
    <View style={s.screen}>
      <Stack.Screen options={{ title: b.kind === 'weekly' ? 'Weekly brief' : 'Daily brief', headerShown: false }} />
      <ScrollView contentContainerStyle={[s.margins, s.content, { paddingTop: top, paddingBottom: clearOfZone(replyZone(bottom)) }]} testID="brief-scroll">
        <View style={s.byline} accessible accessibilityLabel={`By ${author.name}${author.role ? `, ${author.role}` : ''}, ${clockTime(b.createdAt)}`} testID="brief-byline">
          <AgentAvatar profile={b.profile} size={40} decorative />
          <View style={s.bylineText}>
            <Text style={s.author}>{author.name}</Text>
            <Text style={s.meta}>{[author.role, clockTime(b.createdAt)].filter(Boolean).join(' · ')}</Text>
          </View>
        </View>
        <View style={s.headline}>
          <Text style={s.title} accessibilityRole="header">
            {b.title}
          </Text>
          <Text style={s.meta}>{briefDateLine(b.kind, b.createdAt, b.body, now)}</Text>
        </View>
        {brief.stale ? <Notice>Offline. This is the copy saved on this phone.</Notice> : null}
        {chips.length ? (
          <View style={s.chips}>
            <SectionHeader title="Decisions in this brief" />
            <View style={s.chips} accessibilityLabel="Decisions in this brief">
              {chips.map(({ ref, chip }) => (
                <DecisionChip key={ref} refText={ref} title={labels.get(ref) ?? null} chip={chip} />
              ))}
            </View>
          </View>
        ) : null}
        <Markdown text={text} palette={p} variant="reader" onLink={onLink} onCopy={(code) => void copyText(code, () => undefined)} />
      </ScrollView>
      <FloatingHeader leading="back" onLeading={back} />
      <View style={[s.replyZone, { paddingBottom: bottom + s.replyZone.paddingBottom }]} pointerEvents="box-none">
        <CanvasFade edge="bottom" height={replyZone(bottom)} />
        <ReplyCapsule name={author.name} onPress={() => router.push({ pathname: '/chat/[backend]/[session]', params: { backend: record.id, session: 'new', profile: b.profile } })} />
      </View>
    </View>
  )
}

/**
 * Height of the Reply capsule's zone from the screen bottom (safe area, lift, capsule, a breath
 * above it). The fade spans it, and the content inset clears it (`clearOfZone`, the nav capsule's
 * helper), so the last line of a brief ("Source: ...") is never under the capsule (D6b).
 */
function replyZone(safeBottom: number): number {
  return safeBottom + space.md + size.primaryTap + space.md
}

function ReplyCapsule({ name, onPress }: { name: string; onPress: () => void }) {
  const s = useThemedStyles(styles)
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={`Reply to ${name}`}
      accessibilityHint="Opens a chat"
      testID="brief-reply"
      style={({ pressed }) => [s.reply, pressed && s.pressed]}
    >
      <Icon name="messageCircle" color="ink" />
      <Text style={s.replyText}>Reply to {name}</Text>
    </Pressable>
  )
}

function DecisionChip({ refText, title, chip }: { refText: string; title: string | null; chip: ChipState }) {
  const s = useThemedStyles(styles)
  const open = chip.state === 'open'
  const label = open ? 'Decide' : chip.text
  // N-6: the backend's word for what this is, next to the brief's own words.
  const real = chip.state === 'open' ? [chip.kind, chip.itemTitle].filter(Boolean).join(': ') : ''
  // Same invariant as openChip above: resolveChip's route is regex-built and real.
  return (
    <Pressable
      disabled={!open}
      onPress={() => (chip.state === 'open' ? router.push(chip.route as Href) : undefined)}
      accessibilityRole="button"
      accessibilityLabel={`Decision: ${title ?? refText}.${real ? ` ${real}.` : ''} ${label}`}
      accessibilityState={{ disabled: !open }}
      testID={`chip-${refText}`}
      style={({ pressed }) => [s.chip, pressed && s.pressed]}
    >
      <View style={s.chipText}>
        {real ? (
          <Text testID={`chip-kind-${refText}`} style={chip.state === 'open' && chip.highRisk ? s.chipKindRisk : s.chipKind} numberOfLines={1}>
            {real}
          </Text>
        ) : null}
        <Text style={s.chipTitle} numberOfLines={2}>
          {title ?? 'Decision'}
        </Text>
      </View>
      {open ? (
        <View style={s.decide}>
          <Text style={s.decideText}>Decide</Text>
        </View>
      ) : (
        <Text style={s.chipState}>{chip.text}</Text>
      )}
    </Pressable>
  )
}

const styles = (t: Theme) =>
  StyleSheet.create({
    screen: { flex: 1, backgroundColor: t.colors.canvas },
    margins: { paddingHorizontal: t.space.screen },
    content: { gap: t.space.lg },
    byline: { flexDirection: 'row', alignItems: 'center', gap: t.space.sm, paddingTop: t.space.xs },
    bylineText: { flex: 1, gap: 2 },
    author: { ...t.type.bodyMedium, color: t.colors.ink },
    meta: { ...t.type.callout, color: t.colors.ink2 },
    headline: { gap: t.space.xs },
    // The editorial headline: the display step in the regular face (mockup 05), not the medium.
    title: { ...t.type.display, fontFamily: t.type.body.fontFamily, color: t.colors.ink },
    chips: { gap: t.space.xs },
    chip: {
      minHeight: t.size.primaryTap,
      borderRadius: t.radius.inner,
      backgroundColor: t.colors.surface,
      paddingHorizontal: t.space.md,
      paddingVertical: t.space.sm,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: t.space.sm
    },
    chipText: { flexShrink: 1, gap: 2 },
    chipKind: { ...t.type.captionMedium, color: t.colors.ink2 },
    chipKindRisk: { ...t.type.captionMedium, color: t.colors.risk },
    chipTitle: { ...t.type.callout, color: t.colors.ink },
    chipState: { ...t.type.calloutMedium, color: t.colors.ink2 },
    decide: { minHeight: t.space.xl, borderRadius: t.radius.pill, backgroundColor: t.colors.primary, paddingHorizontal: t.space.md, alignItems: 'center', justifyContent: 'center' },
    decideText: { ...t.type.calloutMedium, color: t.colors.onPrimary },
    pressed: { opacity: 0.8 },
    replyZone: { position: 'absolute', left: 0, right: 0, bottom: 0, alignItems: 'center', paddingBottom: t.space.md },
    reply: {
      minHeight: t.size.primaryTap,
      flexDirection: 'row',
      alignItems: 'center',
      gap: t.space.xs,
      paddingHorizontal: t.space.lg,
      borderRadius: t.radius.pill,
      backgroundColor: t.colors.float,
      // Dark mode too: the capsule floats over reading text, so it gets the soft dark shadow (D6b).
      ...(t.scheme === 'light' ? t.shadow.float : t.shadow.floatDark)
    },
    replyText: { ...t.type.bodyMedium, color: t.colors.ink }
  })
