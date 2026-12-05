/**
 * D0 QA fixture: the agent avatar set in both themes, side by side, plus the type scale and the
 * icon set. Rendered by the dev-only route app/dev/avatars.tsx and by the gallery test. Not
 * reachable in preview or production builds (the route renders nothing there).
 */
import { ScrollView, StyleSheet, Text, View } from 'react-native'

import { AgentAvatar, type AvatarState } from '../agent-avatar'
import { AGENTS } from '../agent-identity'
import { Icon, icons, type IconName } from '../icon'
import { colors, radius, space, type, type Scheme } from '../theme'

const PROFILES = Object.keys(AGENTS)
const FALLBACKS = ['research-bot', 'sales', 'ops-1']
const SIZES = [20, 32, 48, 96]
const STATES: { state: AvatarState; count?: number }[] = [{ state: 'idle' }, { state: 'working' }, { state: 'waiting', count: 2 }, { state: 'waiting', count: 12 }]

function Panel({ scheme }: { scheme: Scheme }) {
  const c = colors[scheme]
  const label = (t: string) => <Text style={[type.captionMedium, { color: c.ink2 }]}>{t}</Text>
  return (
    <View style={[s.panel, { backgroundColor: c.canvas }]} testID={`gallery-${scheme}`}>
      <Text style={[type.title, { color: c.ink }]}>{scheme === 'light' ? 'Light' : 'Dark'}</Text>
      {label('Agents (README §5.2) and the human')}
      <View style={s.grid}>
        {PROFILES.map((p) => (
          <View key={p} style={s.cell}>
            <AgentAvatar profile={p} size={48} scheme={scheme} />
            <Text style={[type.caption, { color: c.ink }]}>{AGENTS[p].name}</Text>
          </View>
        ))}
        <View style={s.cell}>
          <AgentAvatar human={{ name: 'Kuda', initials: 'KP' }} size={48} scheme={scheme} />
          <Text style={[type.caption, { color: c.ink }]}>Kuda</Text>
        </View>
      </View>
      {label('Unknown profiles (hash fallback)')}
      <View style={s.grid}>
        {FALLBACKS.map((p) => (
          <View key={p} style={s.cell}>
            <AgentAvatar profile={p} size={48} scheme={scheme} />
            <Text style={[type.caption, { color: c.ink }]} numberOfLines={1}>
              {p}
            </Text>
          </View>
        ))}
      </View>
      {label('States: idle, working, waiting 2, waiting 12')}
      <View style={s.row}>
        {STATES.map((st, i) => (
          <AgentAvatar key={i} profile={i % 2 ? 'linus' : 'default'} size={48} scheme={scheme} state={st.state} count={st.count} />
        ))}
      </View>
      {label('Sizes 20 / 32 / 48 / 96')}
      <View style={[s.row, { alignItems: 'flex-end' }]}>
        {SIZES.map((n) => (
          <AgentAvatar key={n} profile="meredith" size={n} scheme={scheme} state={n === 96 ? 'working' : 'idle'} />
        ))}
      </View>
      {label('Type scale 13 / 15 / 17 / 22 / 30')}
      <View style={{ gap: space.xxs }}>
        <Text style={[type.display, { color: c.ink }]}>Display 30</Text>
        <Text style={[type.title, { color: c.ink }]}>Title 22</Text>
        <Text style={[type.body, { color: c.ink }]}>Body 17, the quiet default</Text>
        <Text style={[type.callout, { color: c.ink2 }]}>Callout 15, secondary</Text>
        <Text style={[type.caption, { color: c.ink3 }]}>Caption 13, tertiary</Text>
        <Text style={[type.mono, { color: c.ink, backgroundColor: c.surface, borderRadius: radius.inner, padding: space.sm }]}>hermes hq pair --backend main</Text>
      </View>
      {label('Icons (Lucide, 1.75 stroke)')}
      <View style={[s.row, { flexWrap: 'wrap' }]}>
        {(Object.keys(icons) as IconName[]).map((n) => (
          <Icon key={n} name={n} color={c.ink} />
        ))}
      </View>
      {label('Surfaces and accents')}
      <View style={s.row}>
        {[c.surface, c.float, c.secondary, c.primary, c.waiting, c.ok, c.risk].map((bg, i) => (
          <View key={i} style={{ width: 32, height: 32, borderRadius: radius.circle(32), backgroundColor: bg }} />
        ))}
      </View>
    </View>
  )
}

export function AvatarGallery() {
  return (
    <ScrollView contentContainerStyle={s.content} testID="avatar-gallery">
      <Panel scheme="light" />
      <Panel scheme="dark" />
    </ScrollView>
  )
}

const s = StyleSheet.create({
  content: { paddingBottom: space.xxl },
  panel: { padding: space.screen, gap: space.md },
  grid: { flexDirection: 'row', flexWrap: 'wrap', rowGap: space.md, columnGap: space.xs },
  cell: { width: 72, alignItems: 'center', gap: space.xs },
  row: { flexDirection: 'row', alignItems: 'center', gap: space.lg }
})
