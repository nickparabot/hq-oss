/**
 * Briefs (A8, PRD S9, AC-53; redesign slice D5, mockup 05): Briefs, PRs and Deploys of the
 * selected backend, one section open at a time (progressive disclosure). Labelled Briefs in the nav
 * capsule (PRD v1.3 §4) and always present (README A9).
 *
 *   FloatingHeader   backend capsule
 *   Briefs           large title; "<backend> · N unread"
 *   Briefs ˅         collapsible SectionHeader (open by default)
 *     (•)(face) Two blockers on Sales…           <- unread dot, author face, title
 *               Nick · Daily · Today       [1 decision]
 *   Pull requests ›  collapsible, read-only
 *   Deploys ›        collapsible, read-only
 *
 *  - Briefs: newest first with unread dots; the list and the last 30 bodies open offline
 *    (encrypted cache) and say how old they are.
 *  - PRs and Deploys: read-only status from C3's integrations. Nothing here merges or deploys
 *    (R6); a merge or deploy is an agent's ask in Needs you (Home).
 */
import { router, useFocusEffect } from 'expo-router'
import { useCallback, useState } from 'react'
import { Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native'

import { backendName, clientFor } from '../../src/backends'
import { BackendHttpError } from '../../src/backends/client'
import { ago, type OpsFeatures } from '../../src/backends/registry'
import type { BackendRecord } from '../../src/backends/store'
import { briefDate, type BriefFeed } from '../../src/ops/briefs'
import { deployTone, opsErrorText, parseDeploys, parsePrs, reviewLabel, type DeployRow, type PrRow } from '../../src/ops/integrations'
import { briefBook } from '../../src/ops/store'
import { Chip, Notice, useNow } from '../../src/ui'
import { AgentAvatar } from '../../src/ui/agent-avatar'
import { agentIdentity } from '../../src/ui/agent-identity'
import { TabRootHeader, useRegistry, useSelectedBackend } from '../../src/ui/backend-switcher'
import { EmptyState, SectionHeader } from '../../src/ui/lists'
import { useNavCapsuleInset } from '../../src/ui/nav-capsule'
import { ScreenTitle } from '../../src/ui/screen-title'
import { openExternal } from '../../src/ui/sheet'
import { useThemedStyles, type Theme } from '../../src/ui/theme'

type Section = 'briefs' | 'prs' | 'deploys'

export default function OpsTab() {
  const s = useThemedStyles(styles)
  const { all, record } = useSelectedBackend()
  const ops = useRegistry().get(record?.id ?? '')?.ops ?? null
  if (!record) {
    return (
      <View style={s.screen}>
        <TabRootHeader title="Briefs" />
        <View style={s.margins}>
          <ScreenTitle title="Briefs" />
        </View>
      </View>
    )
  }
  return <Ops key={record.id} record={record} all={all} ops={ops} />
}

function errorText(error: unknown): string {
  if (error instanceof BackendHttpError) return opsErrorText(error.code)
  return "Can't reach this backend."
}

function Ops({ record, all, ops }: { record: BackendRecord; all: readonly BackendRecord[]; ops: OpsFeatures | null }) {
  const s = useThemedStyles(styles)
  const now = useNow()
  const navInset = useNavCapsuleInset()
  const [open, setOpen] = useState<Section | null>('briefs')
  const [feed, setFeed] = useState<BriefFeed | null>(null)
  const [briefError, setBriefError] = useState('')
  const [prs, setPrs] = useState<{ rows: PrRow[]; note: string } | null>(null)
  const [deploys, setDeploys] = useState<{ rows: DeployRow[]; note: string } | null>(null)
  const [refreshing, setRefreshing] = useState(false)

  const loadBriefs = useCallback(async () => {
    const cached = await briefBook.cached(record.id).catch(() => null)
    if (cached) setFeed((f) => f ?? cached)
    try {
      setFeed(await briefBook.refresh(record.id, clientFor(record)))
      setBriefError('')
    } catch (error) {
      setBriefError(errorText(error))
    }
  }, [record])

  const loadPrs = useCallback(async () => {
    try {
      const r = parsePrs(await clientFor(record).githubPrs())
      setPrs(r ? { rows: r.prs, note: r.errors.length ? `${r.errors.length} repo${r.errors.length === 1 ? '' : 's'} could not be read.` : '' } : { rows: [], note: "Couldn't read this." })
    } catch (error) {
      setPrs({ rows: [], note: errorText(error) })
    }
  }, [record])

  const loadDeploys = useCallback(async () => {
    try {
      const rows = parseDeploys(await clientFor(record).deployApps())
      setDeploys(rows ? { rows, note: '' } : { rows: [], note: "Couldn't read this." })
    } catch (error) {
      setDeploys({ rows: [], note: errorText(error) })
    }
  }, [record])

  const load = useCallback(
    async (which: Section | null) => {
      if (which === 'briefs') await loadBriefs()
      if (which === 'prs' && ops?.github) await loadPrs()
      if (which === 'deploys' && ops?.deploy) await loadDeploys()
    },
    [loadBriefs, loadPrs, loadDeploys, ops?.github, ops?.deploy]
  )

  useFocusEffect(
    useCallback(() => {
      void load(open)
    }, [load, open])
  )

  const toggle = (x: Section) => setOpen((o) => (o === x ? null : x))
  const unread = feed?.unread.length ?? 0
  const sections: { id: Section; title: string; show: boolean; meta: string }[] = [
    { id: 'briefs', title: 'Briefs', show: true, meta: unread ? `${unread} unread` : feed ? `${feed.briefs.length}` : '' },
    { id: 'prs', title: 'Pull requests', show: ops?.github === true, meta: prs ? `${prs.rows.length} open` : '' },
    { id: 'deploys', title: 'Deploys', show: ops?.deploy === true, meta: deploys ? `${deploys.rows.length} apps` : '' }
  ]
  const name = backendName(record)

  return (
    <View style={s.screen}>
      <TabRootHeader record={record} all={all} link={null} title="Briefs" />
      <ScrollView
        // D2.1: scrolls under the floating NavCapsule; the last section clears it.
        contentContainerStyle={[s.margins, s.content, { paddingBottom: navInset }]}
        testID="ops-scroll"
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => {
              setRefreshing(true)
              void load(open).finally(() => setRefreshing(false))
            }}
          />
        }
      >
        <ScreenTitle title="Briefs" subline={unread ? `${name} · ${unread} unread` : name} />
        {sections
          .filter((x) => x.show)
          .map((x) => (
            <View key={x.id} style={s.section}>
              <SectionHeader
                title={x.title}
                meta={x.meta || undefined}
                metaTone={x.id === 'briefs' && unread ? 'strong' : 'quiet'}
                expanded={open === x.id}
                onToggle={() => toggle(x.id)}
                testID={`ops-section-${x.id}`}
              />
              {open === x.id && x.id === 'briefs' ? <BriefList record={record} feed={feed} error={briefError} now={now} /> : null}
              {open === x.id && x.id === 'prs' ? <PrList state={prs} /> : null}
              {open === x.id && x.id === 'deploys' ? <DeployList state={deploys} /> : null}
            </View>
          ))}
        <Text style={s.foot}>Read-only. Merges and deploys are asked for by an agent and answered in Needs you on Home.</Text>
      </ScrollView>
    </View>
  )
}

function Loading() {
  const s = useThemedStyles(styles)
  return <Text style={s.muted}>Loading…</Text>
}

function BriefList({ record, feed, error, now }: { record: BackendRecord; feed: BriefFeed | null; error: string; now: number }) {
  const s = useThemedStyles(styles)
  if (!feed) return error ? <Notice tone="error">{error}</Notice> : <Loading />
  return (
    <View style={s.list}>
      {feed.stale && feed.at ? <Notice>Offline. Showing briefs from {ago(feed.at, now)}.</Notice> : null}
      {!feed.briefs.length ? <EmptyState icon="newspaper" title="No briefs yet" body="An agent publishes one with `hermes hq brief publish`." testID="briefs-empty" /> : null}
      {feed.briefs.map((b) => {
        const unread = feed.unread.includes(b.id)
        const when = briefDate(b.createdAt, now)
        const author = agentIdentity(b.profile).name
        return (
          <Pressable
            key={b.id}
            onPress={() => router.push(`/brief/${record.id}/${b.id}`)}
            accessibilityRole="button"
            accessibilityLabel={`${unread ? 'Unread. ' : ''}${b.kind === 'weekly' ? 'Weekly' : 'Daily'} brief: ${b.title}. ${when}${b.decisions ? `. ${b.decisions} decision${b.decisions === 1 ? '' : 's'}` : ''}`}
            testID={`brief-${b.id}`}
            style={({ pressed }) => [s.briefRow, pressed && s.pressed]}
          >
            <View style={[s.unreadDot, unread && s.unreadOn]} testID={unread ? `brief-unread-${b.id}` : undefined} />
            <AgentAvatar profile={b.profile} size={40} decorative />
            <View style={s.briefText}>
              <Text style={unread ? s.briefTitleUnread : s.briefTitle} numberOfLines={2}>
                {b.title}
              </Text>
              <Text style={s.muted} numberOfLines={1}>
                {author} · {b.kind === 'weekly' ? 'Weekly' : 'Daily'} · {when}
              </Text>
            </View>
            {b.decisions ? <Chip text={`${b.decisions} decision${b.decisions === 1 ? '' : 's'}`} tone="warn" /> : null}
          </Pressable>
        )
      })}
      {error && !feed.stale ? <Notice tone="error">{error}</Notice> : null}
    </View>
  )
}

function PrList({ state }: { state: { rows: PrRow[]; note: string } | null }) {
  const s = useThemedStyles(styles)
  if (!state) return <Loading />
  return (
    <View style={s.list}>
      {state.note ? <Notice tone={state.rows.length ? 'warn' : 'error'}>{state.note}</Notice> : null}
      {!state.rows.length && !state.note ? <Text style={s.muted}>No open pull requests.</Text> : null}
      {state.rows.map((r) => {
        const review = reviewLabel(r.review, r.draft)
        return (
          <Pressable
            key={r.key}
            onPress={() => openExternal(r.url)}
            accessibilityRole="link"
            accessibilityLabel={`${r.repo} pull request ${r.number}: ${r.title}. ${review.text}. Opens GitHub.`}
            style={({ pressed }) => [s.card, pressed && s.pressed]}
          >
            <Text style={s.cardTitle} numberOfLines={2}>
              {r.title}
            </Text>
            <View style={s.cardMeta}>
              <Text style={s.muted}>
                {r.repo}#{r.number}
                {r.author ? ` · ${r.author}` : ''}
              </Text>
              <Chip text={review.text} tone={review.tone} />
            </View>
          </Pressable>
        )
      })}
    </View>
  )
}

function DeployList({ state }: { state: { rows: DeployRow[]; note: string } | null }) {
  const s = useThemedStyles(styles)
  if (!state) return <Loading />
  return (
    <View style={s.list}>
      {state.note ? <Notice tone="error">{state.note}</Notice> : null}
      {state.rows.map((d) => (
        <View
          key={d.key}
          accessible
          accessibilityLabel={`${d.app}${d.environment ? ` ${d.environment}` : ''}: ${d.error ? opsErrorText(d.error) : d.state}${d.commit ? `, commit ${d.commit}` : ''}`}
          style={s.card}
        >
          <View style={s.cardHead}>
            <Text style={s.cardTitle}>
              {d.app}
              {d.environment ? <Text style={s.env}> · {d.environment}</Text> : null}
            </Text>
            <Chip text={d.error ? 'Unreadable' : d.state} tone={deployTone(d)} />
          </View>
          <Text style={s.muted}>{d.error ? opsErrorText(d.error) : [d.branch, d.commit].filter(Boolean).join(' @ ') || 'No commit reported'}</Text>
        </View>
      ))}
    </View>
  )
}

const styles = (t: Theme) =>
  StyleSheet.create({
    screen: { flex: 1, backgroundColor: t.colors.canvas },
    margins: { paddingHorizontal: t.space.screen },
    content: { gap: t.space.xs },
    section: { gap: t.space.xxs },
    list: { gap: t.space.xs },
    muted: { ...t.type.callout, color: t.colors.ink2 },
    foot: { ...t.type.caption, color: t.colors.ink2, paddingTop: t.space.md },
    pressed: { opacity: 0.8 },
    // Messages-style rows: no card, no divider; the unread dot keeps its column when read.
    briefRow: { minHeight: t.size.primaryTap + t.space.xs, flexDirection: 'row', alignItems: 'center', gap: t.space.sm, paddingVertical: t.space.xs },
    unreadDot: { width: 8, height: 8, borderRadius: 4, marginRight: -t.space.xxs },
    unreadOn: { backgroundColor: t.colors.primary },
    briefText: { flex: 1, gap: 2 },
    briefTitle: { ...t.type.body, color: t.colors.ink },
    briefTitleUnread: { ...t.type.bodyMedium, color: t.colors.ink },
    card: { minHeight: t.size.primaryTap, backgroundColor: t.colors.surface, borderRadius: t.radius.card, paddingHorizontal: t.space.screen, paddingVertical: t.space.md, gap: t.space.xs },
    cardHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: t.space.xs },
    cardMeta: { flexDirection: 'row', alignItems: 'center', gap: t.space.xs, flexWrap: 'wrap' },
    cardTitle: { ...t.type.bodyMedium, color: t.colors.ink, flexShrink: 1 },
    env: { ...t.type.body, color: t.colors.ink2 }
  })
