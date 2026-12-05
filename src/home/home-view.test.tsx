/**
 * Home's presentational pieces and the DecisionCard (slice D2, PRD v1.3 §4, README §5.6).
 *
 * The rules (AC-21 order, AC-22 actions, AC-28 snooze, AC-57 stale) are covered where they live
 * (src/decisions/*.test.ts). These tests pin what the re-skin must not lose: the accessible names
 * the old Inbox and Chats tabs had, 48 dp targets, the AC-23a line, and sentence-case labels.
 */
import { fireEvent, render, screen } from '@testing-library/react-native'
import { StyleSheet } from 'react-native'

import { DecisionAction, DecisionActions, DecisionCard } from '../ui/decision-card'
import { colors, size } from '../ui/theme'
import { ChatRow, ChatsHeader, Greeting, GroupLabel, NeedsYouHeader, PinnedAgents, SearchField, approvalsTodayLine, greetingFor, helloLine, summaryLine } from './home-view'

type Styled = { props: { style?: unknown } }
const flat = (node: Styled) => StyleSheet.flatten(node.props.style as never) as Record<string, unknown>

describe('Greeting', () => {
  it('greets by local time of day', () => {
    expect(greetingFor(new Date(2026, 10, 1, 7))).toBe('Good morning')
    expect(greetingFor(new Date(2026, 10, 1, 13))).toBe('Good afternoon')
    expect(greetingFor(new Date(2026, 10, 1, 21))).toBe('Good evening')
  })

  it('says how many things need you and how many agents work, singular and plural', () => {
    expect(summaryLine(0, 0)).toBe('Nothing needs you')
    expect(summaryLine(1, 1)).toBe('1 thing needs you · 1 agent working')
    expect(summaryLine(3, 2)).toBe('3 things need you · 2 agents working')
    expect(summaryLine(2, 0)).toBe('2 things need you')
  })

  it('renders the greeting as a header and the summary line', async () => {
    await render(<Greeting now={new Date(2026, 10, 1, 9)} needs={2} working={null} approvalsToday={0} />)
    expect(screen.getByRole('header', { name: 'Good morning' })).toBeTruthy()
    expect(screen.getByTestId('home-summary').props.children).toBe('2 things need you')
  })

  it('D2.1: adds the operator name only when the backend knows it, never an invented one', async () => {
    const nine = new Date(2026, 10, 1, 9)
    expect(helloLine(nine, 'Kuda')).toBe('Good morning, Kuda')
    expect([helloLine(nine), helloLine(nine, null), helloLine(nine, '  ')]).toEqual(['Good morning', 'Good morning', 'Good morning'])
    await render(<Greeting now={nine} needs={0} working={0} approvalsToday={0} name="Kuda" />)
    expect(screen.getByRole('header', { name: 'Good morning, Kuda' })).toBeTruthy()
  })

  it('D2.1: AC-23a is one quiet grey line under the greeting', async () => {
    expect([approvalsTodayLine(0), approvalsTodayLine(1), approvalsTodayLine(2)]).toEqual(['No high-risk approvals today', '1 high-risk approval today', '2 high-risk approvals today'])
    await render(<Greeting now={new Date(2026, 10, 1, 9)} needs={3} working={1} approvalsToday={2} />)
    const line = screen.getByTestId('approvals-today')
    expect(line).toHaveTextContent('2 high-risk approvals today')
    expect(flat(line).color).toBe(colors.light.ink2)
  })
})

describe('PinnedAgents (AC-10 roster as faces)', () => {
  it('keeps the roster a11y labels (working / waiting on you) and opens the agent on tap', async () => {
    const open = jest.fn()
    await render(
      <PinnedAgents
        agents={[
          { profile: 'nick', label: 'Nick', state: 'idle', waiting: 0, onPress: open },
          { profile: 'linus', label: 'Linus', state: 'working', waiting: 0, onPress: jest.fn() },
          { profile: 'meredith', label: 'Meredith · agentbox', state: 'working', waiting: 2, onPress: jest.fn() }
        ]}
      />
    )
    expect(screen.getByRole('button', { name: 'Nick' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Linus, working' })).toBeTruthy()
    // A waiting count wins over working: the face shows the amber badge.
    expect(screen.getByRole('button', { name: 'Meredith · agentbox, waiting on you' })).toBeTruthy()
    expect(screen.getAllByTestId('avatar-waiting-badge', { includeHiddenElements: true })).toHaveLength(1)
    await fireEvent.press(screen.getByRole('button', { name: 'Nick' }))
    expect(open).toHaveBeenCalledTimes(1)
    for (const b of screen.getAllByRole('button')) expect(flat(b).minHeight).toBeGreaterThanOrEqual(size.tap)
  })

  it('D2.1: the row fades at its trailing edge (scrollable, not clipped) and the fade takes no taps', async () => {
    await render(<PinnedAgents agents={[{ profile: 'nick', label: 'Nick', state: 'idle', waiting: 0, onPress: jest.fn() }]} />)
    const fade = screen.getByTestId('canvas-fade-right', { includeHiddenElements: true })
    const st = flat(fade)
    expect(st).toMatchObject({ position: 'absolute', right: 0, top: 0, bottom: 0, pointerEvents: 'none' })
    expect(st.width).toBeGreaterThan(0)
    // The content's trailing padding is at least the fade, so the last face can scroll clear of it.
    expect(flat({ props: { style: screen.getByTestId('pinned-agents').props.contentContainerStyle } }).paddingRight).toBeGreaterThanOrEqual(st.width as number)
  })

  it('shows placeholders while the roster loads', async () => {
    await render(<PinnedAgents agents={null} />)
    expect(screen.queryAllByRole('button')).toHaveLength(0)
    expect(screen.getByTestId('pinned-agents')).toBeTruthy()
  })
})

describe('Needs you headers', () => {
  it('D2.1: the Needs you header shows only the open count; the AC-23a line moved to the greeting', async () => {
    await render(<NeedsYouHeader open={3} />)
    expect(screen.getByRole('header', { name: 'Needs you, 3 open' })).toHaveTextContent('Needs you · 3')
    expect(screen.queryByTestId('approvals-today')).toBeNull()
  })

  it('an empty Needs you header is just the title', async () => {
    await render(<NeedsYouHeader open={0} />)
    expect(screen.getByRole('header', { name: 'Needs you' })).toHaveTextContent('Needs you')
  })

  it('labels the T1 and T0 groups in sentence case with their count (B.6)', async () => {
    await render(<GroupLabel title="High risk" count={2} />)
    const h = screen.getByRole('header', { name: 'High risk, 2' })
    expect(flat(h).textTransform).toBeUndefined()
  })
})

describe('Chats', () => {
  it('the agent filter pill names the current filter', async () => {
    const onFilter = jest.fn()
    await render(<ChatsHeader filterLabel="All agents" onFilter={onFilter} />)
    await fireEvent.press(screen.getByRole('button', { name: 'Showing All agents. Filter chats by agent' }))
    expect(onFilter).toHaveBeenCalled()
  })

  it('a row keeps the old label shape and long-press hint; live state replaces the time', async () => {
    const onLong = jest.fn()
    await render(
      <>
        <ChatRow profile="linus" title="Deploy" preview="Shipped." right="5 min ago" onPress={jest.fn()} onLong={onLong} />
        <ChatRow profile="nick" title="Plan" preview="" right="1 h ago" live="waiting" onPress={jest.fn()} onLong={jest.fn()} />
        <ChatRow profile="nick" title="Nick's chat" preview="Bot Chat" right="" onPress={jest.fn()} pinned />
      </>
    )
    const row = screen.getByRole('button', { name: 'Deploy. Shipped.. 5 min ago' })
    expect(row.props.accessibilityHint).toBe('Long-press for more actions')
    await fireEvent(row, 'longPress')
    expect(onLong).toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Plan. . Waiting on you' })).toBeTruthy()
    expect(screen.getByRole('button', { name: "Nick's chat. Bot Chat. " }).props.accessibilityHint).toBeUndefined()
  })

  it('search keeps its accessible name', async () => {
    const onChange = jest.fn()
    await render(<SearchField value="" onChange={onChange} />)
    await fireEvent.changeText(screen.getByLabelText('Search chats'), 'deploy')
    expect(onChange).toHaveBeenCalledWith('deploy')
  })
})

describe('DecisionCard (AC-22 collapsed item)', () => {
  it('T1: risk pill, Deny and Review, snooze; nothing approves from the card', async () => {
    const deny = jest.fn()
    const snooze = jest.fn()
    await render(
      <DecisionCard highRisk profile="linus" source="Approval · agentbox" title="Run a terminal command?" meta="rm -rf build" age="12 min" onMore={snooze} testID="card">
        <DecisionActions>
          <DecisionAction label="Deny" danger onPress={deny} />
          <DecisionAction label="Review" primary onPress={jest.fn()} />
        </DecisionActions>
      </DecisionCard>
    )
    expect(screen.getByText('High risk')).toBeTruthy()
    expect(screen.getByText('Approval · agentbox')).toBeTruthy()
    expect(screen.getByText('12 min')).toBeTruthy()
    const names = screen.getAllByRole('button').map((b) => b.props.accessibilityLabel)
    expect(names).toEqual(['Snooze', 'Deny', 'Review'])
    expect(names.some((n: string) => /approve/i.test(n))).toBe(false)
    await fireEvent.press(screen.getByRole('button', { name: 'Deny' }))
    expect(deny).toHaveBeenCalled()
    await fireEvent.press(screen.getByRole('button', { name: 'Snooze' }))
    expect(snooze).toHaveBeenCalled()
    for (const b of screen.getAllByRole('button')) {
      const st = flat(b)
      expect(Math.max(Number(st.minHeight ?? 0), Number(st.height ?? 0))).toBeGreaterThanOrEqual(size.tap)
    }
  })

  it('T0: the recommended option carries its hint in the name; disabled says so and does not fire', async () => {
    const pick = jest.fn()
    await render(
      <DecisionCard source="Question · agentbox" title="Which branch?" age="1 min">
        <DecisionActions>
          <DecisionAction label="Other options" onPress={jest.fn()} />
          <DecisionAction label="main" primary hint="Recommended" disabled onPress={pick} />
        </DecisionActions>
      </DecisionCard>
    )
    expect(screen.queryByText('High risk')).toBeNull()
    const rec = screen.getByRole('button', { name: 'main, Recommended' })
    expect(rec.props.accessibilityState).toMatchObject({ disabled: true })
    await fireEvent.press(rec)
    expect(pick).not.toHaveBeenCalled()
    expect(flat(rec).borderWidth ?? 0).toBe(0)
  })
})
