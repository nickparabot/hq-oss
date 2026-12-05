/**
 * @jest-environment node
 *
 * AC-C1 (spec A.3): one pure classifier, table-driven, plus the C-3 / AC-C10 static guard: Needs
 * you, the agent-face counts and push never import it.
 */
import fs from 'fs'
import path from 'path'

import { kindChip, kindOf, kindOfSource, normaliseSource, segmentOf, SOURCE_TABLE, sourceLabel } from './chat-kind'

const CONVERSATIONS = ['hq', 'cli', 'tui', 'desktop', 'webui', 'acp', 'local', 'telegram', 'whatsapp', 'whatsapp_cloud', 'discord', 'slack', 'signal', 'matrix', 'mattermost', 'email', 'sms', 'bluebubbles', 'weixin', 'wecom', 'feishu', 'dingtalk', 'qqbot', 'yuanbao']
const AUTOMATIONS: [string, string][] = [
  ['webhook', 'Webhook'],
  ['msgraph_webhook', 'Webhook'],
  ['wecom_callback', 'Webhook'],
  ['cron', 'Cron'],
  ['kanban', 'Kanban'],
  ['subagent', 'Subagent'],
  ['delegate', 'Subagent'],
  ['oneshot', 'One-shot'],
  ['api_server', 'API'],
  ['tool', 'Tool'],
  ['bot_room', 'Group member'],
  ['relay', 'Relay']
]

describe('kindOf: the A.3 table (AC-C1)', () => {
  it.each(CONVERSATIONS)('%s is a Conversation with no label', (source) => {
    expect(kindOf({ id: 's', source })).toBe('conversation')
    expect(sourceLabel(source)).toBe('')
  })

  it.each(AUTOMATIONS)('%s is an Automation labelled %s', (source, label) => {
    expect(kindOf({ id: 's', source })).toBe('automation')
    expect(sourceLabel(source)).toBe(label)
  })

  it('the exported table is exactly the spec table', () => {
    expect(SOURCE_TABLE.filter((r) => r.kind === 'conversation').map((r) => r.source)).toEqual(CONVERSATIONS)
    expect(SOURCE_TABLE.filter((r) => r.kind === 'automation').map((r) => [r.source, r.label])).toEqual(AUTOMATIONS)
  })

  it('empty, missing, unknown and unseen sources are Automations (rule 4: fail toward Automations)', () => {
    expect(kindOf({ id: 's', source: '' })).toBe('automation')
    expect(kindOf({ id: 's' })).toBe('automation')
    expect(kindOf({ id: 's', source: undefined })).toBe('automation')
    expect(kindOf({ id: 's', source: 'UNKNOWN' })).toBe('automation')
    expect(kindOf({ id: 's', source: 'something_new' })).toBe('automation')
    expect(kindOf({ id: 's', source: 42 })).toBe('automation')
    expect(kindOf({ id: 's', source: '   ' })).toBe('automation')
  })

  it('trims and lowercases before the lookup', () => {
    expect(normaliseSource('  Telegram ')).toBe('telegram')
    expect(kindOf({ id: 's', source: '  Telegram ' })).toBe('conversation')
    expect(kindOf({ id: 's', source: 'WEBHOOK' })).toBe('automation')
    expect(sourceLabel(' Cron ')).toBe('Cron')
  })

  it('rule 1: a canonical Bot Chat is a Conversation whatever its source', () => {
    expect(kindOf({ id: 'bot-1', source: 'webhook' }, { botChatIds: new Set(['bot-1']) })).toBe('conversation')
    expect(kindOf({ id: 'other', source: 'webhook' }, { botChatIds: new Set(['bot-1']) })).toBe('automation')
  })

  it('rule 2: continued by you (C-10) is a Conversation on this phone', () => {
    expect(kindOf({ id: 's-9', source: 'cron' }, { continued: new Set(['s-9']) })).toBe('conversation')
    expect(kindOf({ id: 's-9', source: '' }, { continued: new Set(['s-9']) })).toBe('conversation')
    // kindOfSource is rules 3 and 4 only: what started it.
    expect(kindOfSource('cron')).toBe('automation')
  })

  it('never reads the title', () => {
    expect(kindOf({ id: 's', source: 'webhook', title: 'Chat with Kuda' } as { id: string; source: string })).toBe('automation')
  })
})

describe('labels, segments and the chip', () => {
  it('"Other" carries the raw source as plain text, cut to 24 characters', () => {
    expect(sourceLabel('')).toBe('Other')
    expect(sourceLabel(undefined)).toBe('Other')
    expect(sourceLabel('foo_bar')).toBe('Other · foo_bar')
    expect(sourceLabel('a_very_long_source_name_from_the_future')).toBe('Other · a_very_long_source_name_')
    expect(sourceLabel('bad\nsource')).toBe('Other · badsource')
  })

  it('segments: Webhook, Cron, Kanban, everything else Other', () => {
    expect(['webhook', 'msgraph_webhook', 'wecom_callback'].map(segmentOf)).toEqual(['webhook', 'webhook', 'webhook'])
    expect(segmentOf('cron')).toBe('cron')
    expect(segmentOf('kanban')).toBe('kanban')
    expect(['subagent', 'oneshot', 'api_server', 'tool', 'bot_room', 'relay', '', undefined, 'something_new'].map(segmentOf)).toEqual(Array(9).fill('other'))
  })

  it('AC-C11: the chip names the run; a Conversation has none', () => {
    expect(kindChip('webhook')).toBe('Webhook run')
    expect(kindChip('something_new')).toBe('Other run')
    expect(kindChip(undefined)).toBe('Other run')
    expect(kindChip('hq')).toBe('')
  })
})

describe('C-3 / AC-C10: Needs you, the faces and push never see the classifier', () => {
  const root = path.resolve(__dirname, '..', '..')
  const read = (f: string) => fs.readFileSync(path.join(root, f), 'utf8')
  const NEVER = [
    'src/home/use-needs-you.ts',
    'src/home/needs-you-fold.ts',
    'src/home/model.ts',
    'src/decisions/inbox.ts',
    'src/decisions/sync.ts',
    'src/decisions/kanban.ts',
    'src/chat/requests.ts',
    'src/push/runtime.ts',
    'src/ui/agent-avatar.tsx'
  ]
  it.each(NEVER)('%s does not import chat-kind or automations', (f) => {
    const src = read(f)
    expect(src).not.toMatch(/chat-kind|\/automations'/)
  })

  it('the face counts (model.ts waitingCount / attributeLive) take every live session', () => {
    expect(read('src/home/model.ts')).not.toMatch(/source/)
  })
})
