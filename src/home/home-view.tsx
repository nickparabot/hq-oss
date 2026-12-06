/**
 * Home's presentational pieces (PRD v1.3 §4, redesign README §5, slice D2). Pure layout: the data
 * and every rule (AC-21 order, AC-22 actions, AC-28 snooze, AC-57 stale) live in the container,
 * app/(tabs)/home.tsx. Kept apart so the QA harness and tests can render them with fixtures.
 *
 *   Greeting          "Good morning[, <name>]" + "2 things need you · 1 agent working", then
 *                     today's high-risk approval count as one quiet line (AC-23a)
 *   PinnedAgents      one face per profile, its state (working arc / waiting badge), its name;
 *                     the trailing edge fades, so the row reads as scrollable
 *   NeedsYouHeader    "Needs you · 3": the open count only; D7c: the fold's disclosure button
 *   NeedsYouSummary   the folded section: "12 waiting · 3 high risk" and the waiting faces (D7c)
 *   ShowAllRow        "Show all 12" under the first 3 cards (D7c)
 *   GroupLabel        "High risk · 1" / "Questions and requests · 2" (B.6: T1 and T0 apart)
 *   ChatsHeader       "Chats" + the agent filter pill ("All agents")
 *   ChatRow           face, title, preview, time or live state; an Automation's source chip (D8,
 *                     D8.1) and the amber waiting pill (D8.1)
 *   AutomationsRow    D8: every Automation behind one row ("27 this week · Webhook: …")
 *   SearchField       the pill search input (opened from the header)
 */
import type { ReactNode } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'

import { AgentAvatar, badgeText, type AvatarState } from '../ui/agent-avatar'
import { CanvasFade } from '../ui/fade'
import { Icon } from '../ui/icon'
import { colors as palette, useTheme, useThemedStyles, type Theme } from '../ui/theme'
import { automationsA11y, automationsMeta, shownLabel, type AutomationsSummary } from './automations'

/** "Good morning" before 12:00, "Good afternoon" before 18:00, then "Good evening" (local time). */
export function greetingFor(date: Date): string {
  const h = date.getHours()
  return h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening'
}

/** "2 things need you · 1 agent working". Zero needs reads as calm; zero working is left out. */
export function summaryLine(needs: number, working: number): string {
  const first = needs === 0 ? 'Nothing needs you' : `${needs} ${needs === 1 ? 'thing needs' : 'things need'} you`
  return working > 0 ? `${first} · ${working} ${working === 1 ? 'agent' : 'agents'} working` : first
}

/** "Good morning, Kuda" when the backend knows the operator's name; never an invented one. */
export function helloLine(date: Date, name?: string | null): string {
  const who = name?.trim()
  return who ? `${greetingFor(date)}, ${who}` : greetingFor(date)
}

/** AC-23a as one quiet line under the greeting: "2 high-risk approvals today". */
export function approvalsTodayLine(today: number): string {
  if (today <= 0) return 'No high-risk approvals today'
  return `${today} high-risk ${today === 1 ? 'approval' : 'approvals'} today`
}

export function Greeting({
  now,
  needs,
  working,
  approvalsToday,
  name
}: {
  now: Date
  needs: number
  working: number | null
  /** Today's high-risk approval count (AC-23a). */
  approvalsToday: number
  /** The operator's name, only when the backend reports one. */
  name?: string | null
}) {
  const s = useThemedStyles(greetingStyles)
  return (
    <View style={s.wrap}>
      <Text style={s.hello} accessibilityRole="header" numberOfLines={1}>
        {helloLine(now, name)}
      </Text>
      <Text style={s.summary} testID="home-summary">
        {summaryLine(needs, working ?? 0)}
      </Text>
      <Text style={s.quiet} testID="approvals-today">
        {approvalsTodayLine(approvalsToday)}
      </Text>
    </View>
  )
}

const greetingStyles = (t: Theme) =>
  StyleSheet.create({
    wrap: { gap: t.space.xxs, paddingTop: t.space.xs, paddingBottom: t.space.md },
    hello: { ...t.type.display, color: t.colors.ink },
    summary: { ...t.type.callout, color: t.colors.ink2 },
    quiet: { ...t.type.caption, color: t.colors.ink2 }
  })

export interface PinnedAgent {
  profile: string
  /** Display name (`name · backend` when another backend has the same profile, AC-10). */
  label: string
  state: AvatarState
  /** Sessions of this profile waiting on you. */
  waiting: number
  onPress: () => void
  /** D8 (C-6): long-press, or the TalkBack action "More for <agent>", opens the agent's sheet. */
  onMore?: () => void
}

const AGENT_FACE = 56
/** The pinned row's trailing fade: about half a face, so a cut face reads as "more this way". */
const AGENT_FADE = AGENT_FACE / 2 + 8

/** The pinned agent row (AC-10). `null` while the roster loads: three quiet placeholders. */
export function PinnedAgents({ agents }: { agents: PinnedAgent[] | null }) {
  const s = useThemedStyles(agentStyles)
  return (
    <View style={s.strip}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={s.row} accessibilityLabel="Agents" testID="pinned-agents">
        {agents === null
          ? [0, 1, 2, 3].map((i) => (
              <View key={i} style={s.item}>
                <View style={s.placeholder} />
                <View style={s.namePlaceholder} />
              </View>
            ))
          : agents.map((a) => {
              const state = a.state === 'waiting' || a.waiting > 0 ? 'waiting' : a.state
              const status = state === 'waiting' ? ', waiting on you' : state === 'working' ? ', working' : ''
              return (
                <Pressable
                  key={a.profile}
                  onPress={a.onPress}
                  onLongPress={a.onMore}
                  accessibilityRole="button"
                  accessibilityLabel={`${a.label}${status}`}
                  accessibilityHint="Opens its Bot Chat"
                  accessibilityActions={a.onMore ? [{ name: 'longpress', label: `More for ${a.label}` }] : undefined}
                  onAccessibilityAction={a.onMore ? (e) => e.nativeEvent.actionName === 'longpress' && a.onMore?.() : undefined}
                  testID={`agent-${a.profile}`}
                  style={({ pressed }) => [s.item, pressed && s.pressed]}
                >
                  <AgentAvatar profile={a.profile} size={AGENT_FACE} state={state} count={a.waiting} decorative />
                  <Text style={s.name} numberOfLines={1}>
                    {a.label}
                  </Text>
                </Pressable>
              )
            })}
      </ScrollView>
      {/* Decorative; taps pass through. The row's trailing padding lets the last face scroll clear of it. */}
      <CanvasFade edge="right" width={AGENT_FADE} />
    </View>
  )
}

const agentStyles = (t: Theme) =>
  StyleSheet.create({
    // Bleed to the screen edges so the row visibly scrolls past the margin.
    strip: { marginHorizontal: -t.space.screen },
    row: { paddingLeft: t.space.screen - t.space.xs, paddingRight: AGENT_FADE, paddingVertical: t.space.xs, gap: t.space.xxs },
    item: { width: AGENT_FACE + t.space.lg, minHeight: t.size.tap, alignItems: 'center', gap: t.space.xs, paddingTop: t.space.xs, paddingBottom: t.space.xxs, borderRadius: t.radius.inner },
    pressed: { opacity: 0.7 },
    name: { ...t.type.caption, color: t.colors.ink2, maxWidth: AGENT_FACE + t.space.lg },
    placeholder: { width: AGENT_FACE, height: AGENT_FACE, borderRadius: AGENT_FACE / 2, backgroundColor: t.colors.surface },
    namePlaceholder: { width: AGENT_FACE * 0.7, height: t.space.sm, borderRadius: t.space.xs, backgroundColor: t.colors.surface }
  })

/**
 * "Needs you · 3": the open count only. Today's high-risk approval count (AC-23a) is the quiet
 * line under the greeting (D2.1), so the two numbers never sit side by side.
 *
 * D7c: with `onToggle` it is the section's disclosure button (a chevron, the a11y expanded state);
 * the label and the count are unchanged. Folding is a view choice on this phone: the count always
 * counts every open item.
 */
export function NeedsYouHeader({ open, expanded, onToggle }: { open: number; expanded?: boolean; onToggle?: () => void }) {
  const s = useThemedStyles(sectionStyles)
  const label = open > 0 ? `Needs you, ${open} open` : 'Needs you'
  const title = (
    <Text style={s.title} accessibilityRole={onToggle ? undefined : 'header'} accessibilityLabel={onToggle ? undefined : label} testID="needs-you-header">
      Needs you{open > 0 ? <Text style={s.count}> · {open}</Text> : null}
    </Text>
  )
  if (!onToggle) return <View style={s.head}>{title}</View>
  return (
    <Pressable
      onPress={onToggle}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ expanded: !!expanded }}
      aria-expanded={!!expanded}
      accessibilityHint={expanded ? 'Folds the list on this phone. Nothing is snoozed.' : 'Shows what needs you'}
      accessibilityActions={[foldAction(!!expanded)]}
      onAccessibilityAction={(e) => e.nativeEvent.actionName === 'activate' && onToggle()}
      testID="needs-you-toggle"
      style={({ pressed }) => [s.head, s.toggle, pressed && s.pressed]}
    >
      {title}
      <Icon name={expanded ? 'chevronUp' : 'chevronDown'} color="ink2" />
    </Pressable>
  )
}

/** AC-C19: the one accessibility action the fold offers, on the header and the summary row alike. */
export function foldAction(expanded: boolean): { name: 'activate'; label: string } {
  return { name: 'activate', label: expanded ? 'Collapse Needs you' : 'Expand Needs you' }
}

/**
 * "12 waiting · 3 high risk waiting": the folded section's one line (high risk in the risk colour).
 * AC-C22: "<M> high risk waiting" counts open T1 items now, so it never reads as a mismatch with the
 * greeting's "<N> high-risk approvals today" (the day's total). Omitted when M is 0.
 */
export function foldSummary(waiting: number, high: number): { waiting: string; high: string } {
  return { waiting: `${waiting} waiting`, high: high > 0 ? `${high} high risk waiting` : '' }
}

/** The stacked faces in the folded summary (D7c size). */
export const FOLD_FACE = 28
export const FOLD_FACE_RING = 2
const FACE_RING = FOLD_FACE_RING
/**
 * AC-C20: each face overlaps the previous by at most 30% of its diameter. D8.1 (Nick's D8 QA): at
 * 8 dp the previous face and its 2 dp ring covered 10 dp of the next face, which reached the left
 * eye (it starts about 8.7 dp in). A 4 dp overlap covers 6 dp, so both eyes show on every face.
 */
export const FOLD_FACE_OVERLAP = 4
/** Distance between face origins (24 of 28 dp). */
export const FOLD_FACE_STEP = FOLD_FACE - FOLD_FACE_OVERLAP
const MAX_FACES = 3

/**
 * The folded Needs you (D7c, D8 AC-C19 to AC-C22): one standard-height row with the count, the
 * high-risk count and up to three stacked faces of the agents waiting (then "+n"). A tap opens the
 * section; the only chevron is the header's.
 */
export function NeedsYouSummary({ waiting, high, profiles, onPress }: { waiting: number; high: number; profiles: readonly string[]; onPress: () => void }) {
  const s = useThemedStyles(summaryStyles)
  const text = foldSummary(waiting, high)
  const unique = [...new Set(profiles.filter(Boolean))]
  const faces = unique.slice(0, MAX_FACES)
  const more = unique.length - faces.length
  const ringed = FOLD_FACE + 2 * FACE_RING
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={[text.waiting, text.high].filter(Boolean).join(', ')}
      accessibilityHint="Shows what needs you"
      accessibilityState={{ expanded: false }}
      aria-expanded={false}
      accessibilityActions={[foldAction(false)]}
      onAccessibilityAction={(e) => e.nativeEvent.actionName === 'activate' && onPress()}
      testID="needs-you-summary"
      style={({ pressed }) => [s.row, pressed && s.pressed]}
    >
      {faces.length ? (
        <View style={s.faceLine}>
          <View style={[s.faces, { width: ringed + (faces.length - 1) * FOLD_FACE_STEP }]} testID="needs-you-faces">
            {faces.map((p, i) => (
              <View key={p} style={[s.face, { left: i * FOLD_FACE_STEP, zIndex: faces.length - i }]} testID="needs-you-face">
                <AgentAvatar profile={p} size={FOLD_FACE} decorative />
              </View>
            ))}
          </View>
          {more > 0 ? <Text style={s.more}>+{more}</Text> : null}
        </View>
      ) : null}
      <Text style={s.text} numberOfLines={1}>
        {text.waiting}
        {text.high ? (
          <>
            <Text> · </Text>
            <Text style={s.high} testID="needs-you-summary-high">
              {text.high}
            </Text>
          </>
        ) : null}
      </Text>
    </Pressable>
  )
}

const summaryStyles = (t: Theme) =>
  StyleSheet.create({
    // AC-C21: the standard row height, the same token ChatRow uses.
    row: { minHeight: t.size.row, flexDirection: 'row', alignItems: 'center', gap: t.space.sm, paddingHorizontal: t.space.md, borderRadius: t.radius.card, backgroundColor: t.colors.surface },
    pressed: { opacity: 0.7 },
    faceLine: { flexDirection: 'row', alignItems: 'center', gap: t.space.xxs },
    faces: { height: FOLD_FACE + 2 * FACE_RING },
    // AC-C20: a 2 dp ring in the theme's canvas colour separates neighbours in light and dark.
    face: { position: 'absolute', top: 0, borderRadius: (FOLD_FACE + 2 * FACE_RING) / 2, borderWidth: FACE_RING, borderColor: t.colors.canvas },
    more: { ...t.type.captionMedium, color: t.colors.ink2 },
    text: { ...t.type.bodyMedium, color: t.colors.ink, flex: 1 },
    high: { color: t.colors.risk }
  })

/** "Show all 12" / "Show fewer" under the capped list (D7c). */
export function ShowAllRow({ total, all, onPress }: { total: number; all: boolean; onPress: () => void }) {
  const s = useThemedStyles(sectionStyles)
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={all ? 'Show fewer' : `Show all ${total}`}
      accessibilityState={{ expanded: all }}
      aria-expanded={all}
      testID="needs-you-show-all"
      style={({ pressed }) => [s.showAll, pressed && s.pressed]}
    >
      <Text style={s.showAllText}>{all ? 'Show fewer' : `Show all ${total}`}</Text>
    </Pressable>
  )
}

/**
 * Offer cards (spec 2026-11-12-hq-offer-card-spec §2.2, §7.2; AC-OF-5): one collapsed row inside the
 * Offers group — the profile face, the ask (one line), the why, the evidence line, **Accept** and a
 * chevron. No countdown, no timer, no expiry, no "Approve" (O-13). Accept opens the offer's own
 * screen; the chevron does the same. Neither is a gate: nothing here merges, deploys or approves.
 */
export function OfferRow({
  profile,
  ask,
  why,
  evidence,
  snoozed,
  onAccept,
  onOpen,
  testID
}: {
  profile: string
  ask: string
  why: string
  evidence: string
  snoozed?: boolean
  onAccept: () => void
  onOpen: () => void
  testID?: string
}) {
  const s = useThemedStyles(offerStyles)
  const label = `${profile || 'An agent'}. ${ask}. ${why}${evidence ? `. ${evidence}` : ''}${snoozed ? '. Snoozed' : ''}`
  return (
    <View style={s.row} testID={testID}>
      <Pressable onPress={onOpen} accessibilityRole="button" accessibilityLabel={label} accessibilityHint="Opens the offer" style={({ pressed }) => [s.main, pressed && s.pressed]}>
        <View style={s.faceCol}>
          <AgentAvatar profile={profile} size={32} decorative />
        </View>
        <View style={s.text}>
          <Text style={s.ask} numberOfLines={2}>
            {ask}
          </Text>
          {why ? (
            <Text style={s.why} numberOfLines={1}>
              {why}
            </Text>
          ) : null}
          <View style={s.evidenceLine}>
            {evidence ? (
              <Text style={s.evidence} numberOfLines={1}>
                {evidence}
              </Text>
            ) : null}
            {snoozed ? <Text style={s.snoozeChip}>Snoozed</Text> : null}
          </View>
        </View>
      </Pressable>
      <View style={s.actions}>
        {snoozed ? null : (
          <Pressable onPress={onAccept} accessibilityRole="button" accessibilityLabel={`Accept: ${ask}`} testID={testID ? `${testID}-accept` : undefined} style={({ pressed }) => [s.accept, pressed && s.pressed]}>
            <Text style={s.acceptText}>Accept</Text>
          </Pressable>
        )}
      </View>
    </View>
  )
}

/**
 * The collapsed Offers group (spec §2.2, AC-OF-3): "Offers · N" with the newest ask as its subtitle.
 * Only drawn above three open offers; at 1–3 the rows are expanded instead.
 */
export function OffersGroupRow({ count, subtitle, onPress }: { count: number; subtitle: string; onPress: () => void }) {
  const s = useThemedStyles(offerStyles)
  return (
    <Pressable onPress={onPress} accessibilityRole="button" accessibilityLabel={`Offers, ${count}`} accessibilityState={{ expanded: false }} aria-expanded={false} testID="offers-group-collapsed" style={({ pressed }) => [s.group, pressed && s.pressed]}>
      <View style={s.text}>
        <Text style={s.groupTitle}>
          Offers · {count}
        </Text>
        {subtitle ? (
          <Text style={s.why} numberOfLines={1}>
            {subtitle}
          </Text>
        ) : null}
      </View>
      <Icon name="chevronDown" color="ink2" />
    </Pressable>
  )
}

const offerStyles = (t: Theme) =>
  StyleSheet.create({
    row: { flexDirection: 'row', alignItems: 'center', gap: t.space.xs, paddingVertical: t.space.xs, paddingHorizontal: t.space.sm, marginHorizontal: -t.space.sm, minHeight: t.size.row, borderRadius: t.radius.inner },
    pressed: { opacity: 0.7 },
    main: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: t.space.sm },
    faceCol: { alignItems: 'center', width: 32 },
    text: { flex: 1, minWidth: 0, gap: 1 },
    ask: { ...t.type.bodyMedium, color: t.colors.ink },
    why: { ...t.type.callout, color: t.colors.ink2 },
    evidenceLine: { flexDirection: 'row', alignItems: 'center', gap: t.space.xs },
    evidence: { ...t.type.caption, color: t.colors.ink3, flexShrink: 1 },
    snoozeChip: { ...t.type.caption, color: t.colors.ink3, paddingHorizontal: t.space.xs, borderRadius: t.radius.pill, backgroundColor: t.colors.secondary },
    actions: { flexDirection: 'row', alignItems: 'center', gap: t.space.xxs },
    accept: { minHeight: t.size.tap, justifyContent: 'center', paddingHorizontal: t.space.sm, borderRadius: t.radius.pill, backgroundColor: t.colors.primary },
    acceptText: { ...t.type.calloutMedium, color: t.colors.canvas },
    group: { minHeight: t.size.row, flexDirection: 'row', alignItems: 'center', gap: t.space.sm, paddingHorizontal: t.space.md, borderRadius: t.radius.card, backgroundColor: t.colors.surface },
    groupTitle: { ...t.type.bodyMedium, color: t.colors.ink }
  })

/** A sub-group of Needs you. Sentence case, never uppercase (README A13). */
export function GroupLabel({ title, count }: { title: string; count: number }) {
  const s = useThemedStyles(sectionStyles)
  return (
    <Text style={s.group} accessibilityRole="header" accessibilityLabel={`${title}, ${count}`}>
      {title} · {count}
    </Text>
  )
}

/** "Chats" with the agent filter pill on the right (AC-20: narrows the list to one profile). */
export function ChatsHeader({ filterLabel, onFilter }: { filterLabel: string; onFilter?: () => void }) {
  const s = useThemedStyles(sectionStyles)
  return (
    <View style={s.chatsHead}>
      <Text style={s.title} accessibilityRole="header">
        Chats
      </Text>
      {onFilter ? <FilterPill label={filterLabel} onPress={onFilter} /> : null}
    </View>
  )
}

/** The agent filter pill ("All agents" v). D8: the Automations screen has its own. */
export function FilterPill({ label, onPress, what = 'chats', testID = 'chats-filter' }: { label: string; onPress: () => void; what?: string; testID?: string }) {
  const s = useThemedStyles(sectionStyles)
  return (
    <Pressable onPress={onPress} accessibilityRole="button" accessibilityLabel={`Showing ${label}. Filter ${what} by agent`} testID={testID} style={({ pressed }) => [s.filter, pressed && s.pressed]}>
      <Text style={s.filterText} numberOfLines={1}>
        {label}
      </Text>
      <Icon name="chevronDown" size="sm" color="ink2" />
    </Pressable>
  )
}

const sectionStyles = (t: Theme) =>
  StyleSheet.create({
    head: { paddingTop: t.space.lg, paddingBottom: t.space.sm, gap: 2 },
    // D7c: the disclosure row (title left, chevron right), a 48 dp target.
    toggle: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: t.size.tap + t.space.lg },
    showAll: { minHeight: t.size.tap, alignItems: 'center', justifyContent: 'center', borderRadius: t.radius.pill, backgroundColor: t.colors.secondary },
    showAllText: { ...t.type.calloutMedium, color: t.colors.onSecondary },
    chatsHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: t.space.sm, paddingTop: t.space.xl, paddingBottom: t.space.xs, minHeight: t.size.tap },
    title: { ...t.type.title, color: t.colors.ink },
    count: { color: t.colors.ink2 },
    group: { ...t.type.captionMedium, color: t.colors.ink2, paddingTop: t.space.xs, paddingBottom: t.space.xs },
    filter: { minHeight: t.size.tap, maxWidth: 200, flexDirection: 'row', alignItems: 'center', gap: t.space.xxs, paddingHorizontal: t.space.md, marginRight: -t.space.xxs, borderRadius: t.radius.pill, backgroundColor: t.colors.secondary },
    filterText: { ...t.type.calloutMedium, color: t.colors.ink, flexShrink: 1 },
    pressed: { opacity: 0.7 }
  })

/**
 * One chat. D8.1 (Nick's D8 QA):
 *  - an Automation's source label is a small neutral chip at the start of the preview line
 *    ("Cron"), never plain text squeezed against the time; an unknown source shows "Other" only;
 *  - "Waiting on you" is a compact amber pill under the time, not bare orange text beside the
 *    title, so the title keeps its width ("Working" stays quiet text in place of the time);
 *  - the accessibility label is unchanged: "<title>. <preview>. <label · state>", with the raw
 *    source and "Waiting on you" spelled out for TalkBack. `a11yLabel` overrides it where a
 *    screen composed it differently before (the Automations list), so TalkBack hears the same.
 */
export function ChatRow({
  profile,
  title,
  preview,
  right,
  live,
  onPress,
  onLong,
  pinned = false,
  label = '',
  a11yLabel,
  tag,
  tagLabel,
  testID
}: {
  profile?: string
  title: string
  preview: string
  right: string
  live?: 'working' | 'waiting' | null
  onPress: () => void
  onLong?: () => void
  pinned?: boolean
  /** D8: an Automation's source label ("Cron"). Drawn as a chip (D8.1); read before the state. */
  label?: string
  /** The row's full accessibility label, when the screen composes its own. */
  a11yLabel?: string
  /**
   * D9 (AC-P13): the project tag drawn at the start of the meta line (the mark and the name cut
   * to 16 characters). `tagLabel` (the project's name) is added to the spoken label as
   * "<name> project"; untagged rows read exactly as before.
   */
  tag?: ReactNode
  tagLabel?: string
  testID?: string
}) {
  const s = useThemedStyles(rowStyles)
  const state = live === 'waiting' ? 'Waiting on you' : live === 'working' ? 'Working' : right
  const meta = label ? [label, state].filter(Boolean).join(' · ') : state
  const time = live === 'working' ? 'Working' : right
  const chip = label ? shownLabel(label) : ''
  return (
    <Pressable
      onPress={onPress}
      onLongPress={onLong}
      accessibilityRole="button"
      accessibilityLabel={`${a11yLabel ?? `${title}. ${preview}. ${meta}`}${tag && tagLabel ? `. ${tagLabel} project` : ''}`}
      accessibilityHint={onLong ? 'Long-press for more actions' : undefined}
      accessibilityActions={onLong ? [{ name: 'longpress', label: 'More actions' }] : undefined}
      onAccessibilityAction={onLong ? (e) => e.nativeEvent.actionName === 'longpress' && onLong() : undefined}
      testID={testID}
      style={({ pressed }) => [s.row, pressed && s.pressed]}
    >
      {profile ? <AgentAvatar profile={profile} size={44} state={live === 'working' ? 'working' : 'idle'} decorative /> : null}
      <View style={s.text}>
        <View style={s.titleLine}>
          {pinned ? <Icon name="star" size="sm" color="ink2" filled /> : null}
          <Text style={s.title} numberOfLines={1}>
            {title}
          </Text>
        </View>
        {preview || chip || tag ? (
          <View style={s.previewLine}>
            {tag ?? null}
            {chip ? (
              <View style={s.chip} testID="row-source-chip">
                <Text style={s.chipText} numberOfLines={1}>
                  {chip}
                </Text>
              </View>
            ) : null}
            {preview ? (
              <Text style={s.preview} numberOfLines={1}>
                {preview}
              </Text>
            ) : null}
          </View>
        ) : null}
      </View>
      {time || live === 'waiting' ? (
        <View style={s.end}>
          {time ? (
            <Text style={[s.meta, live === 'working' && s.working]} numberOfLines={1}>
              {time}
            </Text>
          ) : null}
          {live === 'waiting' ? (
            <View style={s.waitingPill} testID="row-waiting-pill">
              <Text style={s.waitingText} allowFontScaling={false} numberOfLines={1}>
                Waiting
              </Text>
            </View>
          ) : null}
        </View>
      ) : null}
    </Pressable>
  )
}

const PILL_H = 20

const rowStyles = (t: Theme) =>
  StyleSheet.create({
    row: { minHeight: t.size.row, flexDirection: 'row', alignItems: 'center', gap: t.space.sm, paddingVertical: t.space.xs, paddingHorizontal: t.space.sm, marginHorizontal: -t.space.sm, borderRadius: t.radius.inner },
    pressed: { backgroundColor: t.colors.surface },
    text: { flex: 1, gap: 2 },
    titleLine: { flexDirection: 'row', alignItems: 'center', gap: t.space.xxs },
    title: { ...t.type.bodyMedium, color: t.colors.ink, flexShrink: 1 },
    previewLine: { flexDirection: 'row', alignItems: 'center', gap: t.space.xs },
    preview: { ...t.type.callout, color: t.colors.ink2, flexShrink: 1 },
    // The small neutral label chip (src/ui Chip, muted tone): secondary fill, ink-2 caption.
    chip: { flexShrink: 0, maxWidth: '60%', borderRadius: t.radius.pill, paddingHorizontal: t.space.xs, paddingVertical: 1, backgroundColor: t.colors.secondary },
    chipText: { ...t.type.captionMedium, color: t.colors.ink2 },
    end: { alignItems: 'flex-end', gap: t.space.xxs, maxWidth: '35%' },
    meta: { ...t.type.caption, color: t.colors.ink3 },
    working: { color: t.colors.ink2 },
    // The one attention colour (README §5.2): amber fill with light-theme ink on it, as the face
    // and Automations badges, so it reads the same in light and dark.
    waitingPill: { height: PILL_H, justifyContent: 'center', paddingHorizontal: t.space.xs, borderRadius: PILL_H / 2, backgroundColor: t.colors.waiting },
    waitingText: { ...t.type.captionMedium, color: palette.light.ink, lineHeight: PILL_H }
  })

/**
 * D8 (spec A.4 item 3): every Automation behind one row, always under the pins, never sorted by
 * time. Leading is the Lucide `workflow` icon on a surface circle (no single agent owns it); the
 * meta is "<N> this week · <Label>: <latest title>" with the latest one's age on the right; the
 * amber badge counts the listed Automation sessions waiting on you (a second signal: Needs you and
 * the faces always count them too, C-3).
 */
export function AutomationsRow({ summary, age, onPress }: { summary: AutomationsSummary; age: string; onPress: () => void }) {
  const s = useThemedStyles(autoStyles)
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={automationsA11y(summary, age)}
      accessibilityHint="Opens Automations"
      testID="chat-automations"
      style={({ pressed }) => [s.row, pressed && s.pressed]}
    >
      <View style={s.lead}>
        <Icon name="workflow" color="ink2" />
      </View>
      <View style={s.text}>
        <Text style={s.title} numberOfLines={1}>
          Automations
        </Text>
        <Text style={s.preview} numberOfLines={1} testID="chat-automations-meta">
          {automationsMeta(summary)}
        </Text>
      </View>
      <View style={s.end}>
        {summary.waiting > 0 ? (
          <View style={s.badge} testID="chat-automations-badge">
            <Text style={s.badgeText} allowFontScaling={false}>
              {badgeText(summary.waiting)}
            </Text>
          </View>
        ) : null}
        {age ? <Text style={s.age}>{age}</Text> : null}
      </View>
    </Pressable>
  )
}

const AUTO_LEAD = 44
const AUTO_BADGE = 20

const autoStyles = (t: Theme) =>
  StyleSheet.create({
    row: { minHeight: t.size.row, flexDirection: 'row', alignItems: 'center', gap: t.space.sm, paddingVertical: t.space.xs, paddingHorizontal: t.space.sm, marginHorizontal: -t.space.sm, borderRadius: t.radius.inner },
    pressed: { backgroundColor: t.colors.surface },
    lead: { width: AUTO_LEAD, height: AUTO_LEAD, borderRadius: AUTO_LEAD / 2, backgroundColor: t.colors.surface, alignItems: 'center', justifyContent: 'center' },
    text: { flex: 1, gap: 2 },
    title: { ...t.type.bodyMedium, color: t.colors.ink },
    preview: { ...t.type.callout, color: t.colors.ink2 },
    // D9 QA polish 6: badge then age on one line, so the age stays centred on the row and on the
    // same right edge as the other rows' times (stacked, the badge pushed the age above centre).
    end: { flexDirection: 'row', alignItems: 'center', gap: t.space.xs },
    age: { ...t.type.caption, color: t.colors.ink3 },
    // The one attention colour (README §5.2): amber fill, light ink on it (about 8:1), as the face badge.
    badge: { minWidth: AUTO_BADGE, height: AUTO_BADGE, paddingHorizontal: t.space.xxs, borderRadius: AUTO_BADGE / 2, backgroundColor: t.colors.waiting, alignItems: 'center', justifyContent: 'center' },
    badgeText: { ...t.type.captionMedium, color: palette.light.ink, lineHeight: AUTO_BADGE }
  })

/** Skeleton for the chat list's first load (PRD 19). */
export function ChatsSkeleton() {
  const s = useThemedStyles(skeletonStyles)
  return (
    <View style={s.wrap} accessible accessibilityLabel="Loading chats">
      {[0, 1, 2, 3].map((i) => (
        <View key={i} style={s.row}>
          <View style={s.face} />
          <View style={s.lines}>
            <View style={[s.line, { width: `${55 + ((i * 13) % 30)}%` }]} />
            <View style={[s.line, s.short, { width: `${35 + ((i * 17) % 40)}%` }]} />
          </View>
        </View>
      ))}
    </View>
  )
}

const skeletonStyles = (t: Theme) =>
  StyleSheet.create({
    wrap: { gap: t.space.md, paddingTop: t.space.xs },
    row: { flexDirection: 'row', alignItems: 'center', gap: t.space.sm },
    face: { width: 44, height: 44, borderRadius: 22, backgroundColor: t.colors.surface },
    lines: { flex: 1, gap: t.space.xs },
    line: { height: t.space.sm, borderRadius: t.space.xs, backgroundColor: t.colors.surface },
    short: { opacity: 0.7 }
  })

/**
 * The search pill (AC-20: title, id and preview). D7c reuses it at the top of the profile pickers
 * (more than 8 profiles), with its own placeholder and label and no autofocus.
 */
export function SearchField({
  value,
  onChange,
  placeholder = 'Search by title or id',
  accessibilityLabel = 'Search chats',
  autoFocus = true,
  testID = 'search-chats'
}: {
  value: string
  onChange: (q: string) => void
  placeholder?: string
  accessibilityLabel?: string
  autoFocus?: boolean
  testID?: string
}) {
  const s = useThemedStyles(searchStyles)
  const { colors } = useTheme()
  return (
    <View style={s.wrap}>
      <Icon name="search" color="ink2" />
      <TextInput
        value={value}
        onChangeText={onChange}
        placeholder={placeholder}
        placeholderTextColor={colors.ink3}
        style={s.input}
        accessibilityLabel={accessibilityLabel}
        returnKeyType="search"
        autoCorrect={false}
        autoFocus={autoFocus}
        testID={testID}
      />
    </View>
  )
}

const searchStyles = (t: Theme) =>
  StyleSheet.create({
    wrap: { minHeight: t.size.tap, flexDirection: 'row', alignItems: 'center', gap: t.space.xs, paddingHorizontal: t.space.md, borderRadius: t.radius.pill, backgroundColor: t.colors.surface, marginTop: t.space.xs, marginBottom: t.space.xs },
    input: { ...t.type.body, color: t.colors.ink, flex: 1, minHeight: t.size.tap, paddingVertical: 0 }
  })
