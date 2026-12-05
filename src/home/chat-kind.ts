/**
 * Conversation or Automation (HQ v2 chats spec, Part A, A.3, decision C-1). The ONE place that
 * decides a chat row's kind; nothing else in the app looks at `source` to place a row.
 *
 * Rules, in this order:
 *  1. the row is a canonical Bot Chat of a profile on its backend -> Conversation;
 *  2. the row is in this phone's continued-by-you set for the backend (C-10) -> Conversation;
 *  3. `source`, trimmed and lowercased, looked up in SOURCES below;
 *  4. anything else (empty, missing, `unknown`, a value not in the table) -> Automation.
 * The system fails toward Automations, never toward Conversations. Titles are never read.
 *
 * Classification only decides WHERE a chat row is listed (C-3). Needs you, the agent faces'
 * waiting badges and push never import this module (chat-kind.test.ts asserts it).
 */

export type ChatKind = 'conversation' | 'automation'

/** The Automations screen's kind filter (A.5): every label outside the first three is "Other". */
export type AutomationSegment = 'webhook' | 'cron' | 'kanban' | 'other'

const CONVERSATION_SOURCES = [
  'hq',
  'cli',
  'tui',
  'desktop',
  'webui',
  'acp',
  'local',
  'telegram',
  'whatsapp',
  'whatsapp_cloud',
  'discord',
  'slack',
  'signal',
  'matrix',
  'mattermost',
  'email',
  'sms',
  'bluebubbles',
  'weixin',
  'wecom',
  'feishu',
  'dingtalk',
  'qqbot',
  'yuanbao'
] as const

/** Automation sources and the label their rows carry (A.3 table). */
const AUTOMATION_LABELS: Readonly<Record<string, string>> = {
  webhook: 'Webhook',
  msgraph_webhook: 'Webhook',
  wecom_callback: 'Webhook',
  cron: 'Cron',
  kanban: 'Kanban',
  subagent: 'Subagent',
  delegate: 'Subagent',
  oneshot: 'One-shot',
  api_server: 'API',
  tool: 'Tool',
  bot_room: 'Group member',
  relay: 'Relay'
}

const CONVERSATIONS: ReadonlySet<string> = new Set(CONVERSATION_SOURCES)

/** Every source the table names, with its kind (for the table-driven test). */
export const SOURCE_TABLE: readonly { source: string; kind: ChatKind; label: string }[] = [
  ...CONVERSATION_SOURCES.map((source) => ({ source, kind: 'conversation' as const, label: '' })),
  ...Object.entries(AUTOMATION_LABELS).map(([source, label]) => ({ source, kind: 'automation' as const, label }))
]

/** Trim, then lowercase. A non-string (missing) source normalises to ''. */
export function normaliseSource(source: unknown): string {
  return typeof source === 'string' ? source.trim().toLowerCase() : ''
}

/** What `kindOf` needs to know about the row's backend on this phone. */
export interface KindContext {
  /** Canonical Bot Chat ids of every profile on the backend (profiles.list, resolved by title). */
  botChatIds?: ReadonlySet<string>
  /** Session ids this phone continued (C-10). */
  continued?: ReadonlySet<string>
}

export function kindOf(row: { id: string; source?: unknown }, ctx: KindContext = {}): ChatKind {
  if (ctx.botChatIds?.has(row.id)) return 'conversation'
  if (ctx.continued?.has(row.id)) return 'conversation'
  return CONVERSATIONS.has(normaliseSource(row.source)) ? 'conversation' : 'automation'
}

/** The kind by `source` alone (rules 3 and 4): what a row is before any phone-local override. */
export function kindOfSource(source: unknown): ChatKind {
  return CONVERSATIONS.has(normaliseSource(source)) ? 'conversation' : 'automation'
}

const OTHER_RAW_MAX = 24

/**
 * The label on an Automation row: "Webhook", "Cron", "Kanban"… An unknown source reads
 * "Other · <raw>" (cut to 24 characters, plain text) so a new source is easy to report; an empty
 * or missing one reads "Other". A Conversation source has no label ('').
 */
export function sourceLabel(source: unknown): string {
  const s = normaliseSource(source)
  if (CONVERSATIONS.has(s)) return ''
  const known = AUTOMATION_LABELS[s]
  if (known) return known
  const raw = typeof source === 'string' ? source.trim().replace(/[\u0000-\u001f\u007f]/g, '') : ''
  return raw ? `Other · ${raw.slice(0, OTHER_RAW_MAX)}` : 'Other'
}

/** The Automations screen segment a source falls under (A.5). */
export function segmentOf(source: unknown): AutomationSegment {
  const label = AUTOMATION_LABELS[normaliseSource(source)]
  return label === 'Webhook' ? 'webhook' : label === 'Cron' ? 'cron' : label === 'Kanban' ? 'kanban' : 'other'
}

/** The one-line chip under an Automation chat's header (AC-C11): "Webhook run", "Other run". */
export function kindChip(source: unknown): string {
  const label = sourceLabel(source)
  return label ? `${label.split(' · ')[0]} run` : ''
}
