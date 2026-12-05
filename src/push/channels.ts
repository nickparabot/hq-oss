/**
 * The Android notification channels of PRD 8.2 (AC-40, AC-77; feasibility G7). Created on first
 * launch with these importances. The ids are the connector's (connector/hq/hq_connector/outbox.py
 * CHANNELS), so the per-device on/off list can be sent to each backend at registration.
 *
 * PRD 8.2 calls them "the six channels" but its table lists seven rows; the connector has the
 * same seven. All seven are created. Each carries the iOS interruption level it maps to in I3.
 *
 * Pure: no React Native imports.
 */
export type ChannelId = 'hq.decisions.urgent' | 'hq.decisions' | 'hq.alerts' | 'hq.turns' | 'hq.briefs' | 'hq.board' | 'hq.security'

export type Importance = 'high' | 'default' | 'low' | 'min'
export type IosLevel = 'time-sensitive' | 'active' | 'passive'

export interface ChannelSpec {
  id: ChannelId
  /** The name Android shows in system settings. */
  name: string
  /** Shown under the name in system settings and on More → Notifications. */
  description: string
  importance: Importance
  /** AC-40 default for the per-device switch. */
  defaultOn: boolean
  /** hq.security can't be turned off in the app (AC-40). */
  mandatory: boolean
  /** I3: the iOS interruption level this channel becomes. */
  ios: IosLevel
}

export const CHANNELS: readonly ChannelSpec[] = [
  { id: 'hq.decisions.urgent', name: 'Approvals, merges, deploys', description: 'A high-risk decision is waiting for you.', importance: 'high', defaultOn: true, mandatory: false, ios: 'time-sensitive' },
  { id: 'hq.decisions', name: 'Questions for you', description: 'An agent asked a question or a card needs your answer.', importance: 'default', defaultOn: true, mandatory: false, ios: 'active' },
  { id: 'hq.alerts', name: 'Problems', description: 'A turn failed or was interrupted.', importance: 'default', defaultOn: true, mandatory: false, ios: 'active' },
  { id: 'hq.turns', name: 'Finished work', description: 'A turn finished in a chat you left running.', importance: 'low', defaultOn: true, mandatory: false, ios: 'passive' },
  { id: 'hq.briefs', name: 'Briefs', description: 'A brief was published.', importance: 'low', defaultOn: true, mandatory: false, ios: 'passive' },
  { id: 'hq.board', name: 'Board updates', description: 'A card you commented on changed status.', importance: 'min', defaultOn: false, mandatory: false, ios: 'passive' },
  { id: 'hq.security', name: 'Device security', description: 'A device was paired with or removed from one of your backends.', importance: 'high', defaultOn: true, mandatory: true, ios: 'time-sensitive' }
]

export const CHANNEL_IDS: readonly ChannelId[] = CHANNELS.map((c) => c.id)

export function isChannelId(v: unknown): v is ChannelId {
  return typeof v === 'string' && (CHANNEL_IDS as readonly string[]).includes(v)
}

export function channelSpec(id: ChannelId): ChannelSpec {
  return CHANNELS.find((c) => c.id === id) as ChannelSpec
}

/** Channels that may alert during quiet hours, when "Let urgent through" is on (AC-43). */
export const URGENT_CHANNELS: ReadonlySet<ChannelId> = new Set(['hq.decisions.urgent', 'hq.security'])

/** Channels whose events are decisions (they count toward the badge, AC-42). */
export const DECISION_CHANNELS: ReadonlySet<ChannelId> = new Set(['hq.decisions.urgent', 'hq.decisions'])

/** The channel the priority bit selects when the event can't be fetched (AC-39a). */
export function fallbackChannel(p: 0 | 1): ChannelId {
  return p === 1 ? 'hq.decisions.urgent' : 'hq.decisions'
}
