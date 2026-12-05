/**
 * D3c: composer v2 controls (src/ui/composer-v2.tsx), the clarify QuestionCard
 * (src/ui/question-card.tsx), and the chat screen's wiring that Jest can't drive end to end
 * (the session runtime, keyboard controller and media controller are native-backed): pinned on
 * the source the same way src/ui/keyboard.test.tsx pins the keyboard wiring.
 */
import fs from 'node:fs'
import path from 'node:path'

import { act, fireEvent, render, screen } from '@testing-library/react-native'
import type { ReactElement } from 'react'

import type { HeldRequest } from '../chat/requests'
import { createScreenSecurity, type ScreenSecurity } from '../platform/screen-security'
import { composerMode, MODE_LABEL, RunningChips, SendCircle } from './composer-v2'
import { RequestCard } from './decision'
import { isQuestion, QuestionCard } from './question-card'
import { ScreenSecurityProvider } from './secure-surface'

const ROOT = path.resolve(__dirname, '../..')
const read = (f: string) => fs.readFileSync(path.join(ROOT, f), 'utf8')

describe('composer v2: one black circle', () => {
  it('is Send when idle, Steer while running with text, Stop while running with an empty field', () => {
    expect(composerMode(false, false)).toBe('send')
    expect(composerMode(false, true)).toBe('send')
    expect(composerMode(true, true)).toBe('steer')
    expect(composerMode(true, false)).toBe('stop')
  })

  it('names itself by mode and keeps the send testID', async () => {
    for (const mode of ['send', 'steer', 'stop'] as const) {
      const view = await render(<SendCircle mode={mode} disabled={false} onPress={jest.fn()} />)
      expect(screen.getByRole('button', { name: MODE_LABEL[mode] }).props.testID).toBe('send')
      await view.unmount()
    }
    expect(MODE_LABEL).toEqual({ send: 'Send', steer: 'Steer', stop: 'Stop the agent' })
  })

  it('long-press on Steer queues; a TalkBack action does the same; Send has no queue gesture', async () => {
    const onPress = jest.fn()
    const onQueue = jest.fn()
    const view = await render(<SendCircle mode="steer" disabled={false} onPress={onPress} onQueue={onQueue} />)
    const btn = screen.getByRole('button', { name: 'Steer' })
    await fireEvent(btn, 'longPress')
    expect(onQueue).toHaveBeenCalledTimes(1)
    expect(btn.props.accessibilityActions).toEqual([{ name: 'queue', label: 'Queue for after this turn' }])
    await fireEvent(btn, 'accessibilityAction', { nativeEvent: { actionName: 'queue' } })
    expect(onQueue).toHaveBeenCalledTimes(2)
    await fireEvent.press(btn)
    expect(onPress).toHaveBeenCalledTimes(1)
    await view.unmount()
    await render(<SendCircle mode="send" disabled={false} onPress={onPress} onQueue={onQueue} />)
    expect(screen.getByRole('button', { name: 'Send' }).props.accessibilityActions).toBeUndefined()
  })

  it('a disabled circle does nothing and says so', async () => {
    const onPress = jest.fn()
    await render(<SendCircle mode="send" disabled onPress={onPress} />)
    const btn = screen.getByRole('button', { name: 'Send' })
    expect(btn).toBeDisabled()
    await fireEvent.press(btn)
    expect(onPress).not.toHaveBeenCalled()
  })

  it('shows Queue and Stop chips only while steering, with the old labels', async () => {
    const onQueue = jest.fn()
    const onStop = jest.fn()
    const view = await render(<RunningChips mode="steer" onQueue={onQueue} onStop={onStop} />)
    await fireEvent.press(screen.getByRole('button', { name: 'Queue for after this turn' }))
    await fireEvent.press(screen.getByRole('button', { name: 'Stop the agent' }))
    expect(onQueue).toHaveBeenCalled()
    expect(onStop).toHaveBeenCalled()
    await view.unmount()
    for (const mode of ['send', 'stop'] as const) {
      const v = await render(<RunningChips mode={mode} onQueue={onQueue} onStop={onStop} />)
      expect(screen.queryByTestId('running-chips')).toBeNull()
      await v.unmount()
    }
  })
})

async function secureNow(): Promise<ScreenSecurity> {
  const sec = createScreenSecurity({ setSecure: async () => undefined })
  await sec.start(true)
  return sec
}

const inSecure = (sec: ScreenSecurity, ui: ReactElement) => <ScreenSecurityProvider value={sec}>{ui}</ScreenSecurityProvider>

function clarify(over: Partial<HeldRequest> = {}): HeldRequest {
  return {
    id: 'r1',
    kind: 'clarify',
    tier: 'T0',
    sessionId: 's1',
    title: 'The agent has a question',
    detail: 'Which branch?',
    replayed: false,
    receivedAt: 1,
    state: 'open',
    clarify: { questions: [{ qid: 'q0', question: 'Which branch should I deploy?\nmore', choices: ['main', 'develop'], multi: false }] },
    ...over
  }
}

describe('QuestionCard (clarify, inline)', () => {
  const actions = () => ({ onReview: jest.fn(), onRefuse: jest.fn(), onQuick: jest.fn() })

  it('is used for T0 clarify only', () => {
    expect(isQuestion(clarify())).toBe(true)
    expect(isQuestion(clarify({ kind: 'approval', tier: 'T1' }))).toBe(false)
    expect(isQuestion(clarify({ kind: 'sudo', tier: 'RO' }))).toBe(false)
  })

  it('one question: Other options on the left, the recommended option on the right; each does what RequestCard did', async () => {
    const sec = await secureNow()
    const a = actions()
    await render(inSecure(sec, <QuestionCard req={clarify()} actions={a} profile="linus" backendLabel="agentbox" />))
    expect(screen.getByText('Which branch should I deploy?')).toBeTruthy()
    expect(screen.getByText('Question · agentbox')).toBeTruthy()
    const buttons = screen.getAllByRole('button').map((b) => b.props.accessibilityLabel)
    expect(buttons).toEqual(['Other options', 'main, Recommended'])
    await fireEvent.press(screen.getByRole('button', { name: 'main, Recommended' }))
    expect(a.onQuick).toHaveBeenCalledWith(expect.objectContaining({ id: 'r1' }), 'main')
    await fireEvent.press(screen.getByRole('button', { name: 'Other options' }))
    expect(a.onReview).toHaveBeenCalled()
    expect(a.onRefuse).not.toHaveBeenCalled()
  })

  it('several or multi-choice questions: only Answer, which opens the decision screen', async () => {
    const sec = await secureNow()
    const a = actions()
    const two = clarify({
      clarify: {
        questions: [
          { qid: 'q0', question: 'First?', choices: ['a'], multi: false },
          { qid: 'q1', question: 'Second?', choices: ['b'], multi: false }
        ]
      }
    })
    const view = await render(inSecure(sec, <QuestionCard req={two} actions={a} />))
    expect(screen.getByText('1 more question')).toBeTruthy()
    expect(screen.getAllByRole('button').map((b) => b.props.accessibilityLabel)).toEqual(['Answer'])
    await fireEvent.press(screen.getByRole('button', { name: 'Answer' }))
    expect(a.onReview).toHaveBeenCalled()
    await view.unmount()
    await render(inSecure(sec, <QuestionCard req={clarify({ clarify: { questions: [{ qid: 'q0', question: 'Pick', choices: ['x', 'y'], multi: true }] } })} actions={actions()} />))
    expect(screen.getAllByRole('button').map((b) => b.props.accessibilityLabel)).toEqual(['Answer'])
  })

  it('stale and sending disable the buttons; superseded shows why and offers nothing', async () => {
    const sec = await secureNow()
    const view = await render(inSecure(sec, <QuestionCard req={clarify({ state: 'stale' })} actions={actions()} />))
    expect(screen.getByText('Reconnecting. You can answer when the backend is back.')).toBeTruthy()
    for (const b of screen.getAllByRole('button')) expect(b).toBeDisabled()
    await view.unmount()
    await render(inSecure(sec, <QuestionCard req={clarify({ state: 'superseded', ended: { reason: 'elsewhere', at: 0 } })} actions={actions()} />))
    expect(screen.queryAllByRole('button')).toEqual([])
    expect(screen.getByText(/Already answered on another device or app/)).toBeTruthy()
  })

  it('renders only once the window is secure (FLAG_SECURE, AC-82)', async () => {
    const waiting: (() => void)[] = []
    const sec = createScreenSecurity({ setSecure: () => new Promise<void>((r) => waiting.push(r)) })
    const started = sec.start(true)
    await act(async () => undefined)
    waiting.shift()?.()
    await started
    await render(inSecure(sec, <QuestionCard req={clarify()} actions={actions()} />))
    expect(screen.queryByTestId('question-card')).toBeNull()
    await act(async () => {
      for (let i = 0; i < 5; i++) {
        while (waiting.length) waiting.shift()?.()
        await new Promise((r) => setImmediate(r))
      }
    })
    expect(screen.getByTestId('question-card')).toBeTruthy()
  })
})

describe('chat screen wiring (D3c)', () => {
  const chat = read('app/chat/[backend]/[session].tsx')

  it('uses the floating header with the agent capsule, keeps the rename and options labels, and hides the stack header', () => {
    expect(chat).toMatch(/<FloatingHeader/)
    expect(chat).toMatch(/<AgentCapsule /)
    expect(chat).toContain('accessibilityLabel={`${title}. Rename`}')
    expect(chat).toContain("accessibilityLabel: 'Chat options'")
    expect(chat).toContain('headerShown: false')
    expect(chat).not.toContain('⋯')
  })

  it('renders ChatRow over displayRows(placeMedia(...))', () => {
    expect(chat).toContain('displayRows(win.items, placeMedia(win.items, media?.all ?? []))')
    expect(chat).toMatch(/renderItem=\{\(\{ item \}\) => <ChatRow row=\{item\} h=\{handlers\} \/>\}/)
    expect(chat).not.toContain('TranscriptRow')
  })

  it('ticks a haptic on send, and discards sent attachments only when the chat closes', () => {
    expect(chat.match(/haptics\.tick\(\)/g)?.length).toBeGreaterThanOrEqual(2)
    expect(chat).not.toMatch(/for \(const a of batch\) discard\(a\)/)
    expect(chat).toContain('sentRef.current.push(...batch)')
    expect(chat).toMatch(/for \(const a of sent\) discard\(a\)/)
  })

  it('composer v2: + circle, the mic inside the pill, one SendCircle, running chips; no bordered text buttons', () => {
    const pill = chat.indexOf('<View style={s.pill}>')
    expect(pill).toBeGreaterThan(-1)
    expect(chat.indexOf('accessibilityLabel="Message"')).toBeGreaterThan(pill)
    expect(chat.indexOf('testID="dictate"')).toBeGreaterThan(pill)
    expect(chat).toContain('testID="attach"')
    expect(chat).toMatch(/<SendCircle mode=\{mode\}/)
    expect(chat).toMatch(/<RunningChips mode=\{mode\} onQueue=\{queue\} onStop=\{stop\} \/>/)
  })

  it('clarify requests render as QuestionCards; every other request keeps RequestCard', () => {
    expect(chat).toMatch(/isQuestion\(r\) \? \(/)
    expect(chat).toContain('<QuestionCard')
    expect(chat).toMatch(/<RequestCard key=\{r\.id\} req=\{r\} actions=\{requestActions\} readOnlyText=/)
  })

  it('no inline fontSize or colour literals in the chat screen', () => {
    expect(chat).not.toMatch(/fontSize:\s*\d/)
    expect(chat).not.toMatch(/#[0-9A-Fa-f]{3,8}\b/)
    expect(chat).not.toMatch(/usePalette/)
  })
})

/**
 * A-V2 C10 / Anton C10 (spec 3.1, AC-90, SR-45): a card this phone's seat may not answer shows
 * who decides instead of buttons. Nothing tappable is drawn: the connector would refuse it.
 */
describe('read-only cards by role (A-V2 C10)', () => {
  const actions = () => ({ onReview: jest.fn(), onRefuse: jest.fn(), onQuick: jest.fn() })
  const approval = (): HeldRequest => ({ ...clarify(), kind: 'approval', tier: 'T1', title: 'The agent wants to run a command' })

  it('a T1 RequestCard with readOnlyText: no Deny, no Review, the deciding owner named', async () => {
    const sec = await secureNow()
    await render(inSecure(sec, <RequestCard req={approval()} actions={actions()} readOnlyText="The owner of Mudiwahood TV decides this." />))
    expect(screen.getByTestId('decides-this').props.children).toBe('The owner of Mudiwahood TV decides this.')
    expect(screen.queryByLabelText('Deny')).toBeNull()
    expect(screen.queryByLabelText('Review')).toBeNull()
  })

  it('a QuestionCard with readOnlyText: no Other options, no answer pill', async () => {
    const sec = await secureNow()
    await render(inSecure(sec, <QuestionCard req={clarify()} actions={actions()} readOnlyText="The owner of Mudiwahood TV decides this." />))
    expect(screen.getByTestId('decides-this')).toBeTruthy()
    expect(screen.queryByLabelText('main, recommended')).toBeNull()
    expect(screen.queryByLabelText('Other options')).toBeNull()
  })
})
