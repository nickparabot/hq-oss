/**
 * A.8 (Kuda, 2026-11-13): "if the agents perform many steps, they all list up and push away the
 * messages". A turn's tool calls now collapse to one Thinking line:
 *
 *  - while a step runs the line is the loading state (spinner, "Thinking", the step in flight, a
 *    clock counting up);
 *  - once the run is over it is "Thought for 1m 40s" with the step count under it;
 *  - the steps stay behind a tap, and each still opens its args and result (AC-15 unchanged).
 *
 * Also pins the empty-state fix: it is no longer a child of the inverted list (Android inverts with
 * a 180° rotation, so the old scaleY counter-flip left the text mirrored left-to-right).
 */
import fs from 'node:fs'
import path from 'node:path'

import { fireEvent, render, screen } from '@testing-library/react-native'

import { activityHead, activitySeconds, type DisplayRow } from '../chat/display'
import type { ToolItem } from '../chat/transcript'
import { ChatRow, type RowHandlers } from './chat'
import { ThemeScope } from './theme'

const ROOT = path.resolve(__dirname, '../..')
const read = (f: string) => fs.readFileSync(path.join(ROOT, f), 'utf8')

function tool(n: number, over: Partial<ToolItem> = {}): ToolItem {
  return { kind: 'tool', id: `t${n}`, name: 'terminal', summary: `npm test -- ${n}`, status: 'done', durationS: 2, ...over }
}

const row = (tools: ToolItem[]): DisplayRow => ({ kind: 'activity', id: 'g1', tools })

function handlers(over: Partial<RowHandlers> = {}): RowHandlers {
  return { onLink: jest.fn(), onCopy: jest.fn(), expandedId: null, onToggle: jest.fn(), openGroups: new Set(), onToggleGroup: jest.fn(), ...over }
}

const shown = () => JSON.stringify(screen.toJSON())

describe('A.8 the Thinking line (pure)', () => {
  it('a finished run is its total time and how many steps it took', () => {
    const tools = Array.from({ length: 12 }, (_, i) => tool(i))
    const head = activityHead(tools, 0)
    expect(head.running).toBe(false)
    expect(head.title).toBe('Thought for 24s')
    expect(head.detail).toBe('12 steps')
    expect(head.elapsed).toBe('')
  })

  it('a long run reads in minutes', () => {
    const head = activityHead([tool(1, { durationS: 60 }), tool(2, { durationS: 40 })], 0)
    expect(head.title).toBe('Thought for 1m 40s')
    expect(head.detail).toBe('2 steps')
  })

  it('a single step is still one line, in the singular', () => {
    const head = activityHead([tool(1)], 0)
    expect(head.title).toBe('Thought for 2s')
    expect(head.detail).toBe('1 step')
  })

  it('a failure is named on the line', () => {
    const head = activityHead([tool(1), tool(2, { status: 'error' })], 0)
    expect(head.failed).toBe(1)
    expect(head.detail).toBe('2 steps · 1 failed')
  })

  it('while a step runs the line is that step, with a clock counting from when it started', () => {
    const tools = [tool(1, { durationS: 5 }), tool(2, { status: 'running', startedAt: 1_000, durationS: undefined })]
    const head = activityHead(tools, 4_000)
    expect(head.running).toBe(true)
    expect(head.title).toBe('Thinking')
    expect(head.detail).toBe('Ran a command · npm test -- 2')
    expect(head.elapsed).toBe('8s')
  })

  it('the clock is the finished steps plus the one in flight', () => {
    const tools = [tool(1, { durationS: 3 }), tool(2, { status: 'running', startedAt: 10_000, durationS: undefined })]
    expect(activitySeconds(tools, 12_000)).toBe(5)
    // A step whose start this phone never saw (a resumed run) adds nothing rather than guessing.
    expect(activitySeconds([tool(3, { status: 'running', durationS: undefined })], 12_000)).toBe(0)
  })
})

describe('A.8 the Thinking line (rendered)', () => {
  it('twelve steps are one line: no step text, no rows stacked over the conversation', async () => {
    const tools = Array.from({ length: 12 }, (_, i) => tool(i))
    await render(
      <ThemeScope scheme="light">
        <ChatRow row={row(tools)} h={handlers()} />
      </ThemeScope>
    )
    expect(screen.getByText('Thought for 24s')).toBeTruthy()
    expect(screen.getByText('12 steps')).toBeTruthy()
    // Not one step's summary is on screen while it is collapsed.
    expect(shown()).not.toContain('npm test -- 11')
    expect(shown()).not.toContain('Ran a command')
  })

  it('a tap asks the screen to open the group', async () => {
    const h = handlers()
    await render(
      <ThemeScope scheme="light">
        <ChatRow row={row([tool(1), tool(2)])} h={h} />
      </ThemeScope>
    )
    await fireEvent.press(screen.getByTestId('activity-head'))
    expect(h.onToggleGroup).toHaveBeenCalledWith('g1')
  })

  it('opened, every step is there, each one still opening its own detail', async () => {
    const tools = Array.from({ length: 12 }, (_, i) => tool(i))
    const h = handlers({ openGroups: new Set(['g1']) })
    await render(
      <ThemeScope scheme="light">
        <ChatRow row={row(tools)} h={h} />
      </ThemeScope>
    )
    expect(screen.getByText('Thought for 24s')).toBeTruthy()
    expect(shown()).toContain('npm test -- 0')
    expect(shown()).toContain('npm test -- 11')
    // Each step is its own row, and pressing one asks for its args/result (AC-15).
    await fireEvent.press(screen.getAllByText('Ran a command')[0])
    expect(h.onToggle).toHaveBeenCalled()
  })

  it('while running the line names the step in flight', async () => {
    const tools = [tool(1, { durationS: 5 }), tool(2, { status: 'running', startedAt: Date.now(), durationS: undefined })]
    await render(
      <ThemeScope scheme="light">
        <ChatRow row={row(tools)} h={handlers()} />
      </ThemeScope>
    )
    expect(screen.getByText('Thinking')).toBeTruthy()
    expect(screen.getByText('Ran a command · npm test -- 2')).toBeTruthy()
  })
})

describe('A.8 the empty state is not inside the inverted list', () => {
  it('the chat screen renders it as an overlay, never as ListEmptyComponent', () => {
    const chat = read('app/chat/[backend]/[session].tsx')
    expect(chat).not.toMatch(/ListEmptyComponent/)
    expect(chat).toMatch(/testID="chat-empty"/)
    // No counter-flip: the transform is what broke on Android (a 180° rotation, not scaleY).
    expect(chat).not.toMatch(/scaleY: -1/)
  })
})
