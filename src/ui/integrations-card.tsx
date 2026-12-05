/**
 * C3 (PRD S6) on the backend detail screen: which read-only integrations the backend has on, and
 * whether its gateway matches the contract HQ was tested against (AC-63). Names only: the
 * connector never sends a URL, token or file path for an integration (R2, SR-1), and this card
 * would not show one if it did.
 */
import { StyleSheet, Text } from 'react-native'

import type { Capabilities, IntegrationsSummary } from '../backends/client'
import { Group, InfoRow } from './detail'
import { useThemedStyles, type Theme } from './theme'

const MAX_NAMES = 5
// The connector's own validators (integrations.py REPO_RE, APP_NAME_RE, ENV_RE): anything else is
// not shown, so a misbehaving backend cannot put a URL or a path on this card.
const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9_.][A-Za-z0-9_.-]{0,99}$/
const APP_NAME_RE = /^[a-z0-9][a-z0-9_.-]{0,63}$/
const ENV_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/

export function repoNames(list: unknown): string[] {
  return Array.isArray(list) ? list.filter((n): n is string => typeof n === 'string' && REPO_RE.test(n)) : []
}

export function appNames(list: unknown): string[] {
  if (!Array.isArray(list)) return []
  return list.flatMap((a: { name?: unknown; environment?: unknown }) => {
    if (typeof a?.name !== 'string' || !APP_NAME_RE.test(a.name)) return []
    const env = typeof a.environment === 'string' && ENV_RE.test(a.environment) && a.environment !== a.name ? a.environment : ''
    return [env ? `${a.name} (${env})` : a.name]
  })
}

function names(ok: string[]): string {
  if (!ok.length) return 'none listed'
  const shown = ok.slice(0, MAX_NAMES).join(', ')
  return ok.length > MAX_NAMES ? `${shown} and ${ok.length - MAX_NAMES} more` : shown
}

const PROVIDERS: Record<string, string> = { coolify: 'Coolify' }

export function contractText(caps: Capabilities): string {
  const tag = caps.contract?.pinned_tag
  const b = caps.contract?.backend
  const pinned = typeof tag === 'string' && tag && tag.length <= 40 ? ` (pinned ${tag})` : ''
  if (!b || b.available === false || b.match == null) return `Not checked${pinned}`
  if (b.match) return `Matches${pinned}`
  const n = Array.isArray(b.drift) ? b.drift.length : 0
  return `${n} change${n === 1 ? '' : 's'} from the tested build${pinned}`
}

export function IntegrationsCard({ integrations }: { integrations: IntegrationsSummary }) {
  const st = useThemedStyles(styles)
  const gh = integrations.github
  const dep = integrations.deploy
  const provider = dep?.provider ? (PROVIDERS[dep.provider] ?? 'Other') : ''
  return (
    <Group title="Integrations">
      <InfoRow label="GitHub pull requests" value={gh?.enabled ? 'On' : 'Off'} />
      {gh?.enabled ? <InfoRow label="Repos" value={names(repoNames(gh.repos))} mono /> : null}
      <InfoRow label="Deploys" value={dep?.enabled ? `On${provider ? `, ${provider}` : ''}` : 'Off'} />
      {dep?.enabled ? <InfoRow label="Apps" value={names(appNames(dep.apps))} mono /> : null}
      <Text style={st.note}>
        {gh?.enabled || dep?.enabled
          ? 'Read-only. Merge and deploy asks go to the agent, which runs its own checks. HQ never merges or deploys itself.'
          : 'None on. The backend operator turns them on with `hermes hq integrations`.'}
      </Text>
    </Group>
  )
}

const styles = (t: Theme) =>
  StyleSheet.create({
    note: { ...t.type.callout, color: t.colors.ink2, paddingVertical: t.space.xs }
  })
