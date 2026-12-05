/**
 * D1 primitives (README §5.6): behaviour, accessibility and the shape rules the design system
 * promises (pills, no outlines, 48 dp targets, one primary per pair, sentence case).
 */
import { act, fireEvent, render, screen } from '@testing-library/react-native'
import { StyleSheet, Text } from 'react-native'

import { AgentCapsule, FloatingHeader, IconCircle, PillButton } from './buttons'
import { haptics } from './haptics'
import { Button, Card, Chip, Notice, StatusBadge } from './index'
import { EmptyState, ListRow, SectionHeader, SegmentedControl } from './lists'
import { LockCoverContext } from './lock-context'
import { NAV_CAPSULE_HEIGHT, NavCapsule, NavCapsuleTabBar, navCapsuleInset, navCapsuleZone } from './nav-capsule'
import { Sheet } from './sheet'
import { colors, radius, size, ThemeScope } from './theme'
import { Toast } from './toast'

jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 24, bottom: 16, left: 0, right: 0 }) }))

type Styled = { props: { style?: unknown } }
const flat = (node: Styled) => StyleSheet.flatten(node.props.style as never) as Record<string, unknown>
const noOutline = (style: Record<string, unknown>) => {
  expect(style.borderWidth ?? 0).toBe(0)
  expect(style.borderColor).toBeUndefined()
}

describe('PillButton', () => {
  it('is a pill with its title as the name; primary is ink, secondary grey, danger a risk label', async () => {
    const onPress = jest.fn()
    await render(
      <>
        <PillButton title="Review" onPress={onPress} />
        <PillButton title="Later" kind="secondary" onPress={jest.fn()} />
        <PillButton title="Deny" kind="danger" onPress={jest.fn()} />
      </>
    )
    const primary = flat(screen.getByRole('button', { name: 'Review' }))
    expect(primary).toMatchObject({ borderRadius: radius.pill, backgroundColor: colors.light.primary, minHeight: size.primaryTap })
    noOutline(primary)
    expect(flat(screen.getByRole('button', { name: 'Later' })).backgroundColor).toBe(colors.light.secondary)
    expect(flat(screen.getByRole('button', { name: 'Deny' })).backgroundColor).toBe(colors.light.secondary)
    expect(flat(screen.getByText('Deny') as Styled).color).toBe(colors.light.risk)
    await fireEvent.press(screen.getByRole('button', { name: 'Review' }))
    expect(onPress).toHaveBeenCalledTimes(1)
  })

  it('busy and disabled do not fire and say so; compact never drops below 48 dp', async () => {
    const onPress = jest.fn()
    await render(
      <>
        <PillButton title="Send" busy onPress={onPress} />
        <PillButton title="Approve" disabled compact onPress={onPress} />
      </>
    )
    const busy = screen.getByRole('button', { name: 'Send' })
    expect(busy.props.accessibilityState).toMatchObject({ busy: true, disabled: true })
    expect(screen.queryByText('Send')).toBeNull()
    await fireEvent.press(busy)
    const off = screen.getByRole('button', { name: 'Approve' })
    expect(off.props.accessibilityState).toMatchObject({ disabled: true })
    expect(flat(off).minHeight).toBe(size.tap)
    await fireEvent.press(off)
    expect(onPress).not.toHaveBeenCalled()
  })

  it('the A-series Button is now a PillButton with the same name and states', async () => {
    await render(<Button title="Pair a backend" kind="secondary" onPress={jest.fn()} accessibilityHint="Opens the scanner" />)
    const b = screen.getByRole('button', { name: 'Pair a backend' })
    expect(b.props.accessibilityHint).toBe('Opens the scanner')
    expect(flat(b)).toMatchObject({ borderRadius: radius.pill, backgroundColor: colors.light.secondary })
  })
})

describe('IconCircle', () => {
  it('a 44 dp circle with hit slop to a 48 dp target, named by its label', async () => {
    const onPress = jest.fn()
    await render(<IconCircle icon="back" accessibilityLabel="Back" onPress={onPress} />)
    const b = screen.getByRole('button', { name: 'Back' })
    const st = flat(b)
    expect(st).toMatchObject({ width: size.iconButton, height: size.iconButton, borderRadius: size.iconButton / 2 })
    expect(size.iconButton + 2 * (b.props.hitSlop as number)).toBeGreaterThanOrEqual(48)
    await fireEvent.press(b)
    expect(onPress).toHaveBeenCalledTimes(1)
  })

  it('float circles carry the one soft shadow in light and none in dark', async () => {
    await render(
      <>
        <IconCircle icon="plus" accessibilityLabel="Light" onPress={jest.fn()} />
        <ThemeScope scheme="dark">
          <IconCircle icon="plus" accessibilityLabel="Dark" onPress={jest.fn()} />
        </ThemeScope>
      </>
    )
    expect(flat(screen.getByRole('button', { name: 'Light' })).boxShadow).toBe('0px 2px 12px rgba(0, 0, 0, 0.06)')
    const dark = flat(screen.getByRole('button', { name: 'Dark' }))
    expect(dark.boxShadow).toBeUndefined()
    expect(dark.backgroundColor).toBe(colors.dark.float)
  })
})

describe('FloatingHeader', () => {
  it('no bar: back circle, title as header, at most two actions, below the safe area', async () => {
    const back = jest.fn()
    const acts = [1, 2, 3].map((n) => ({ icon: 'more' as const, accessibilityLabel: `Action ${n}`, onPress: jest.fn() }))
    await render(<FloatingHeader leading="back" onLeading={back} title="Decision" actions={acts} />)
    const header = flat(screen.getByTestId('floating-header'))
    expect(header.backgroundColor).toBeUndefined()
    expect(header.paddingTop).toBe(24 + 8)
    expect(screen.getByRole('header', { name: 'Decision' })).toBeTruthy()
    expect(screen.getByLabelText('Action 2')).toBeTruthy()
    expect(screen.queryByLabelText('Action 3')).toBeNull()
    await fireEvent.press(screen.getByRole('button', { name: 'Back' }))
    expect(back).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('canvas-fade-top', { includeHiddenElements: true })).toBeTruthy()
  })

  it('close variant and a centre capsule (agent face, name, status) instead of the title', async () => {
    await render(<FloatingHeader leading="close" onLeading={jest.fn()} title="ignored" center={<AgentCapsule profile="linus" name="Linus" status="Working" state="working" />} />)
    expect(screen.getByRole('button', { name: 'Close' })).toBeTruthy()
    expect(screen.queryByText('ignored')).toBeNull()
    expect(screen.getByLabelText('Linus, Working')).toBeTruthy()
    expect(screen.getByText('Working')).toBeTruthy()
  })

  it('the capsule is a button only when it opens something', async () => {
    const onPress = jest.fn()
    await render(<AgentCapsule profile="meredith" name="Meredith" onPress={onPress} />)
    await fireEvent.press(screen.getByRole('button', { name: 'Meredith' }))
    expect(onPress).toHaveBeenCalled()
  })
})

describe('NavCapsule', () => {
  const items = [
    { key: 'home', label: 'Home', icon: 'home' as const },
    { key: 'board', label: 'Board', icon: 'kanban' as const },
    { key: 'briefs', label: 'Briefs', icon: 'newspaper' as const }
  ]

  it('tabs with selected state; a change ticks, re-pressing the active tab does not', async () => {
    const tick = jest.spyOn(haptics, 'selection')
    const onSelect = jest.fn()
    await render(<NavCapsule items={items} activeKey="home" onSelect={onSelect} />)
    expect(screen.getByTestId('nav-capsule-track').props.accessibilityRole).toBe('tablist')
    expect(screen.getByRole('tab', { name: 'Home' }).props.accessibilityState).toEqual({ selected: true })
    expect(screen.getByRole('tab', { name: 'Board' }).props.accessibilityState).toEqual({ selected: false })
    for (const label of ['Home', 'Board', 'Briefs']) expect(screen.getByText(label)).toBeTruthy()
    await fireEvent.press(screen.getByRole('tab', { name: 'Home' }))
    expect(tick).not.toHaveBeenCalled()
    await fireEvent.press(screen.getByRole('tab', { name: 'Briefs' }))
    expect(tick).toHaveBeenCalledTimes(1)
    expect(onSelect.mock.calls).toEqual([['home'], ['briefs']])
    for (const tab of screen.getAllByRole('tab')) expect(flat(tab).minHeight).toBeGreaterThanOrEqual(48)
    tick.mockRestore()
  })

  it('with more than three items only the active one shows its label; every tab keeps its name', async () => {
    const five = [...items, { key: 'chats', label: 'Chats', icon: 'messageCircle' as const }, { key: 'more', label: 'More', icon: 'menu' as const, accessibilityLabel: 'More settings' }]
    await render(<NavCapsule items={five} activeKey="board" onSelect={jest.fn()} />)
    expect(screen.getByText('Board')).toBeTruthy()
    expect(screen.queryByText('Home')).toBeNull()
    expect(screen.getByRole('tab', { name: 'Home' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: 'More settings' })).toBeTruthy()
  })

  it('ships the bottom fade and an inset that clears the capsule and the safe area', async () => {
    await render(<NavCapsule items={items} activeKey="home" onSelect={jest.fn()} />)
    expect(screen.getByTestId('canvas-fade-bottom', { includeHiddenElements: true })).toBeTruthy()
    expect(flat(screen.getByTestId('nav-capsule')).paddingBottom).toBe(16 + 12)
    expect(NAV_CAPSULE_HEIGHT).toBeGreaterThanOrEqual(48)
    expect(navCapsuleInset(16)).toBe(16 + 12 + NAV_CAPSULE_HEIGHT + 16)
    // D2.1: the fade covers the capsule's zone only, so it never washes over a row above it.
    expect(flat(screen.getByTestId('canvas-fade-bottom', { includeHiddenElements: true })).height).toBe(navCapsuleZone(16))
    expect(navCapsuleZone(16)).toBe(16 + 12 + NAV_CAPSULE_HEIGHT)
  })

  it('as the Tabs tabBar: emits tabPress, navigates unless prevented or already focused, long press emits', async () => {
    const routes = [
      { key: 'inbox-k', name: 'inbox' },
      { key: 'ops-k', name: 'ops' }
    ]
    const descriptors = {
      'inbox-k': { options: { title: 'Inbox', tabBarAccessibilityLabel: 'Inbox' } },
      'ops-k': { options: { title: 'Ops', tabBarAccessibilityLabel: 'Ops: briefs, pull requests and deploys' } }
    }
    let prevent = false
    const emit = jest.fn(() => ({ defaultPrevented: prevent }))
    const navigateToTab = jest.fn()
    const props = { state: { index: 0, routes }, descriptors, emitter: { emit }, navigateToTab, insets: { top: 0, bottom: 0, left: 0, right: 0 } } as unknown as Parameters<typeof NavCapsuleTabBar>[0]
    await render(<NavCapsuleTabBar {...props} icons={{ inbox: 'inbox', ops: 'activity' }} />)
    const ops = screen.getByRole('tab', { name: 'Ops: briefs, pull requests and deploys' })
    await fireEvent.press(ops)
    expect(emit).toHaveBeenLastCalledWith({ type: 'tabPress', target: 'ops-k', canPreventDefault: true })
    expect(navigateToTab).toHaveBeenCalledWith('ops-k')
    prevent = true
    await fireEvent.press(ops)
    expect(navigateToTab).toHaveBeenCalledTimes(1)
    prevent = false
    await fireEvent.press(screen.getByRole('tab', { name: 'Inbox' }))
    expect(navigateToTab).toHaveBeenCalledTimes(1)
    await fireEvent(ops, 'longPress')
    expect(emit).toHaveBeenLastCalledWith({ type: 'tabLongPress', target: 'ops-k' })
  })
})

describe('Sheet v2', () => {
  it('32 dp radius, grab handle, left title with a close circle; close, scrim and back all close', async () => {
    const onClose = jest.fn()
    await render(
      <Sheet visible onClose={onClose} title="Switch backend">
        <Text>body</Text>
      </Sheet>
    )
    expect(screen.getByRole('header', { name: 'Switch backend' })).toBeTruthy()
    expect(screen.getByText('body')).toBeTruthy()
    const sheet = screen.getByTestId('sheet')
    expect(flat(sheet)).toMatchObject({ borderTopLeftRadius: radius.sheet, borderTopRightRadius: radius.sheet })
    noOutline(flat(sheet))
    await fireEvent.press(screen.getByRole('button', { name: 'Close sheet' }))
    await fireEvent.press(screen.getByLabelText('Close', { includeHiddenElements: true }))
    // Android back / predictive back is the Modal's onRequestClose.
    const modal = screen.getByTestId('sheet-modal', { includeHiddenElements: true })
    await act(async () => modal.props.onRequestClose())
    expect(onClose).toHaveBeenCalledTimes(3)
  })

  it('not visible while the app lock covers the app, and can drop the close circle', async () => {
    await render(
      <LockCoverContext.Provider value>
        <Sheet visible onClose={jest.fn()} title="Hidden">
          <Text>secret</Text>
        </Sheet>
      </LockCoverContext.Provider>
    )
    expect(screen.queryByText('secret')).toBeNull()
    await render(
      <Sheet visible onClose={jest.fn()} title="Dialog" showClose={false}>
        <Text>x</Text>
      </Sheet>
    )
    expect(screen.queryByRole('button', { name: 'Close sheet' })).toBeNull()
  })

  it('closing unmounts it (no exit animation under test or reduce motion)', async () => {
    const view = await render(
      <Sheet visible onClose={jest.fn()} title="T">
        <Text>body</Text>
      </Sheet>
    )
    await view.rerender(
      <Sheet visible={false} onClose={jest.fn()} title="T">
        <Text>body</Text>
      </Sheet>
    )
    expect(screen.queryByText('body')).toBeNull()
  })
})

describe('Toast (replaces Snackbar, same API)', () => {
  beforeEach(() => jest.useFakeTimers())
  afterEach(() => jest.useRealTimers())

  it('announces the text, runs the action (Undo) and hides after ms', async () => {
    const onAction = jest.fn()
    const onHide = jest.fn()
    await render(<Toast text="Card archived." action="Undo" onAction={onAction} onHide={onHide} ms={6000} />)
    const toast = screen.getByTestId('toast')
    expect(toast.props.accessibilityLiveRegion).toBe('polite')
    expect(screen.getByText('Card archived.')).toBeTruthy()
    const undo = screen.getByRole('button', { name: 'Undo' })
    expect(flat(undo).minHeight).toBeGreaterThanOrEqual(48)
    await fireEvent.press(undo)
    expect(onAction).toHaveBeenCalledTimes(1)
    await act(async () => jest.advanceTimersByTime(5999))
    expect(onHide).not.toHaveBeenCalled()
    await act(async () => jest.advanceTimersByTime(1))
    expect(onHide).toHaveBeenCalledTimes(1)
  })

  it('empty text renders nothing; no action without a handler', async () => {
    const view = await render(<Toast text="" onHide={jest.fn()} />)
    expect(screen.queryByTestId('toast')).toBeNull()
    await view.rerender(<Toast text="Saved." action="Undo" onHide={jest.fn()} />)
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull()
  })
})

describe('SegmentedControl', () => {
  const segs = [
    { key: 'blocked', label: 'Blocked', count: 3 },
    { key: 'done', label: 'Done', count: 0 }
  ] as const

  it('a tablist of 48 dp tabs on a pill track; change ticks, the selected one does nothing', async () => {
    const tick = jest.spyOn(haptics, 'selection')
    const onChange = jest.fn()
    await render(<SegmentedControl segments={segs} value="blocked" onChange={onChange} accessibilityLabel="Board status" testID="seg" />)
    const track = screen.getByTestId('seg')
    expect(track.props.accessibilityRole).toBe('tablist')
    expect(flat(track).borderRadius).toBe(radius.pill)
    const blocked = screen.getByRole('tab', { name: 'Blocked, 3' })
    expect(blocked.props.accessibilityState).toEqual({ selected: true })
    expect(flat(blocked).minHeight).toBe(48)
    await fireEvent.press(blocked)
    expect(onChange).not.toHaveBeenCalled()
    await fireEvent.press(screen.getByRole('tab', { name: 'Done, 0' }))
    expect(onChange).toHaveBeenCalledWith('done')
    expect(tick).toHaveBeenCalledTimes(1)
    tick.mockRestore()
  })
})

describe('Lists, cards and labels', () => {
  it('SectionHeader keeps sentence case and has an optional trailing action', async () => {
    const onAction = jest.fn()
    await render(<SectionHeader title="Needs you" action="See all" actionLabel="See all approvals" onAction={onAction} />)
    const h = screen.getByRole('header', { name: 'Needs you' })
    expect(flat(h).textTransform).toBeUndefined()
    await fireEvent.press(screen.getByRole('button', { name: 'See all approvals' }))
    expect(onAction).toHaveBeenCalled()
  })

  it('ListRow: one name from title, subtitle and meta; 56 dp; no divider', async () => {
    const onPress = jest.fn()
    await render(<ListRow title="Nick" subtitle="Brief ready." meta="2m" chevron onPress={onPress} />)
    const row = screen.getByRole('button', { name: 'Nick, Brief ready., 2m' })
    const st = flat(row)
    expect(st.minHeight).toBe(56)
    noOutline(st)
    expect(st.borderBottomWidth).toBeUndefined()
    await fireEvent.press(row)
    expect(onPress).toHaveBeenCalled()
  })

  it('Card v2 is a flat surface with radius 24 and no border; Chip, StatusBadge and Notice drop outlines', async () => {
    await render(
      <>
        <Card>
          <Text>in card</Text>
        </Card>
        <Chip text="High risk" tone="danger" />
        <StatusBadge status="pending" />
        <Notice tone="error">Couldn&apos;t reach hq.test.</Notice>
      </>
    )
    const card = flat(screen.getByText('in card').parent as unknown as Styled)
    expect(card).toMatchObject({ borderRadius: 24, backgroundColor: colors.light.surface })
    noOutline(card)
    expect(card.boxShadow).toBeUndefined()
    noOutline(flat(screen.getByText('High risk').parent as unknown as Styled))
    expect(screen.getByText('Waiting for confirmation')).toBeTruthy()
    noOutline(flat(screen.getByText('Waiting for confirmation').parent as unknown as Styled))
    noOutline(flat(screen.getByText("Couldn't reach hq.test.").parent as unknown as Styled))
  })

  it('EmptyState: a header, the body, and an optional secondary action', async () => {
    const onAction = jest.fn()
    await render(<EmptyState title="No board on this backend" body="Kanban isn't enabled on hq.test." action="Check again" onAction={onAction} />)
    expect(screen.getByRole('header', { name: 'No board on this backend' })).toBeTruthy()
    await fireEvent.press(screen.getByRole('button', { name: 'Check again' }))
    expect(onAction).toHaveBeenCalled()
  })
})
