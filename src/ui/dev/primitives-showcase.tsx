/**
 * D1 QA fixture: every primitive from README §5.6 in both themes, side by side. Rendered by the
 * dev-only route app/dev/primitives.tsx and by its test. Not reachable in preview or production
 * builds (the route redirects there).
 *
 * Each panel is pinned to one scheme with ThemeScope, so the light and dark screenshots come from
 * one render. Floating pieces (header, capsule, toast) sit in phone-shaped frames so their
 * absolute positioning reads as it does on a screen.
 */
import { useState } from 'react'
import { ScrollView, StyleSheet, Text, View } from 'react-native'

import { AgentAvatar } from '../agent-avatar'
import { AgentCapsule, FloatingHeader, IconCircle, PillButton } from '../buttons'
import { Card, Chip, Notice, StatusBadge } from '../index'
import { EmptyState, ListRow, SectionHeader, SegmentedControl } from '../lists'
import { NavCapsule, type NavItem } from '../nav-capsule'
import { Sheet, SheetRow } from '../sheet'
import { ThemeScope, useThemedStyles, type Scheme, type Theme } from '../theme'
import { Toast } from '../toast'

const NAV: NavItem[] = [
  { key: 'home', label: 'Home', icon: 'home' },
  { key: 'board', label: 'Board', icon: 'squareKanban' },
  { key: 'briefs', label: 'Briefs', icon: 'newspaper' }
]

type Status = 'blocked' | 'running' | 'ready' | 'done'
const SEGMENTS = [
  { key: 'blocked', label: 'Blocked', count: 3 },
  { key: 'running', label: 'Running', count: 5 },
  { key: 'ready', label: 'Ready', count: 9 },
  { key: 'done', label: 'Done', count: 24 }
] as const

const noop = () => undefined

export function PrimitivesPanel({ scheme }: { scheme: Scheme }) {
  const s = useThemedStyles(styles)
  const [tab, setTab] = useState('home')
  const [status, setStatus] = useState<Status>('blocked')
  const [sheet, setSheet] = useState(false)
  return (
    <View style={s.panel} testID={`primitives-${scheme}`}>
      <Text style={s.h1}>{scheme === 'light' ? 'Light' : 'Dark'}</Text>

      <Text style={s.label}>Floating header: back, agent capsule, actions</Text>
      <View style={[s.frame, s.headerFrame]}>
        <FloatingHeader leading="back" onLeading={noop} center={<AgentCapsule profile="linus" name="Linus" status="Working on D1" state="working" />} actions={[{ icon: 'more', accessibilityLabel: 'Chat options', onPress: noop }]} topInset={0} />
      </View>
      <View style={[s.frame, s.headerFrame]}>
        <FloatingHeader leading="close" onLeading={noop} title="Backends" topInset={0} />
      </View>

      <Text style={s.label}>Pill buttons</Text>
      <View style={s.pair}>
        <View style={s.flex}>
          <PillButton title="Deny" kind="danger" onPress={noop} />
        </View>
        <View style={s.flex}>
          <PillButton title="Review" onPress={noop} />
        </View>
      </View>
      <View style={s.wrapRow}>
        <PillButton title="Secondary" kind="secondary" compact inline onPress={noop} />
        <PillButton title="With icon" kind="secondary" compact inline icon="plus" onPress={noop} />
        <PillButton title="Sending" compact inline busy onPress={noop} />
        <PillButton title="Disabled" compact inline disabled onPress={noop} />
      </View>

      <Text style={s.label}>Icon circles: float, secondary, primary</Text>
      <View style={s.wrapRow}>
        <IconCircle icon="back" accessibilityLabel="Back" onPress={noop} />
        <IconCircle icon="plus" accessibilityLabel="Attach" variant="secondary" onPress={noop} />
        <IconCircle icon="stop" accessibilityLabel="Stop" variant="primary" onPress={noop} />
        <IconCircle icon="close" accessibilityLabel="Close" disabled onPress={noop} />
      </View>

      <Text style={s.label}>Segmented control</Text>
      <SegmentedControl segments={SEGMENTS} value={status} onChange={setStatus} accessibilityLabel="Board status" testID={`seg-${scheme}`} />

      <Text style={s.label}>Section header, list rows (no dividers)</Text>
      <View>
        <SectionHeader title="Chats" action="See all" onAction={noop} />
        <ListRow leading={<AgentAvatar profile="default" size={40} decorative />} title="Nick" subtitle="Brief for Monday is ready." meta="2m" onPress={noop} />
        <ListRow leading={<AgentAvatar profile="meredith" size={40} state="waiting" count={1} decorative />} title="Meredith" subtitle="PRD v1.2: one question on Briefs." meta="14m" trailing={<Chip text="Needs you" tone="warn" dot />} onPress={noop} />
        <ListRow leading={<AgentAvatar profile="warren" size={40} decorative />} title="Warren" subtitle="Receipts coded." meta="1h" chevron onPress={noop} />
      </View>

      <Text style={s.label}>Card v2, chips, badges, notices</Text>
      <Card>
        <View style={s.wrapRow}>
          <Chip text="High risk" tone="danger" />
          <Chip text="Waiting" tone="warn" dot />
          <Chip text="Done" tone="good" dot />
          <Chip text="Idle" tone="muted" />
        </View>
        <Text style={s.body}>Merge muchiround#420 into main</Text>
        <Text style={s.meta}>Linus · 3m · zim-platform</Text>
        <StatusBadge status="active" />
      </Card>
      <Notice>Showing the board from 5 minutes ago.</Notice>
      <Notice tone="error">Couldn&apos;t reach hq.test.</Notice>

      <Text style={s.label}>Empty state</Text>
      <EmptyState icon="kanban" title="No board on this backend" body="Kanban isn't enabled on hq.test." action="Check again" onAction={noop} />

      <Text style={s.label}>Sheet v2</Text>
      <PillButton title="Open sheet" kind="secondary" compact inline onPress={() => setSheet(true)} />
      <Sheet visible={sheet} onClose={() => setSheet(false)} title="Switch backend">
        <SheetRow label="Muchiround" detail="Online · 3 waiting" selected onPress={() => setSheet(false)} />
        <SheetRow label="Home lab" detail="Offline" onPress={() => setSheet(false)} />
        <SheetRow label="Forget this backend" danger onPress={() => setSheet(false)} />
      </Sheet>

      <Text style={s.label}>Toast and nav capsule (with the bottom fade)</Text>
      <View style={[s.frame, s.navFrame]}>
        <View style={s.fakeList}>
          {['Agents report results', 'Lists scroll under the fade', 'And never collide with the capsule'].map((t) => (
            <Text key={t} style={s.body}>
              {t}
            </Text>
          ))}
        </View>
        <NavCapsule items={NAV} activeKey={tab} onSelect={setTab} safeBottom={0} />
      </View>
      <View style={[s.frame, s.toastFrame]}>
        <Toast text="Card archived." action="Undo" onAction={noop} onHide={noop} ms={24 * 3600 * 1000} />
      </View>
    </View>
  )
}

export function PrimitivesShowcase() {
  return (
    <ScrollView testID="primitives-showcase">
      <ThemeScope scheme="light">
        <PrimitivesPanel scheme="light" />
      </ThemeScope>
      <ThemeScope scheme="dark">
        <PrimitivesPanel scheme="dark" />
      </ThemeScope>
    </ScrollView>
  )
}

const styles = (t: Theme) =>
  StyleSheet.create({
    panel: { backgroundColor: t.colors.canvas, padding: t.space.screen, gap: t.space.md, paddingBottom: t.space.xxl },
    h1: { ...t.type.title, color: t.colors.ink },
    label: { ...t.type.captionMedium, color: t.colors.ink2, marginTop: t.space.xs },
    body: { ...t.type.body, color: t.colors.ink },
    meta: { ...t.type.caption, color: t.colors.ink2 },
    pair: { flexDirection: 'row', gap: t.space.sm },
    flex: { flex: 1 },
    wrapRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: t.space.sm },
    frame: { position: 'relative', overflow: 'hidden', borderRadius: t.radius.card, backgroundColor: t.colors.canvas, marginHorizontal: -t.space.xs },
    headerFrame: { height: 72 },
    navFrame: { height: 200, backgroundColor: t.colors.canvas },
    fakeList: { padding: t.space.md, gap: t.space.md },
    toastFrame: { height: 80 }
  })
