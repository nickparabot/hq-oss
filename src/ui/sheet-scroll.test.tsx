/**
 * D7c item 2 (Kuda 2026-11-02: "when you have many profiles, there is no scroll, so other profiles
 * get cut out of the viewport"): every Sheet body scrolls inside the 85% cap; the pickers search.
 */
import { act, fireEvent, render, screen } from '@testing-library/react-native'
import { Text } from 'react-native'

import { ProfilePicker, type PickerChats } from '../home/profile-picker'
import { Sheet, SheetRow } from './sheet'

jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 24, left: 0, right: 0 }) }))

const profiles = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ name: `agent${i + 1}`, displayName: `Agent ${i + 1}`, description: i === 6 ? 'Finance and budgets' : '', isDefault: i === 0 }))

function chats(n: number, over: Partial<PickerChats> = {}): PickerChats {
  return {
    profiles: profiles(n) as unknown as PickerChats['profiles'],
    labelOf: (p) => (p as unknown as { displayName: string }).displayName,
    newChatDefault: 'agent1',
    filter: '',
    newChat: jest.fn(),
    setFilter: jest.fn(),
    ...over
  }
}

/** Lay the sheet's scroller out: a box `box` dp tall holding `content` dp of rows. */
async function layout(box: number, content: number) {
  const scroll = screen.getByTestId('sheet-scroll')
  await act(async () => {
    fireEvent(scroll, 'layout', { nativeEvent: { layout: { x: 0, y: 0, width: 400, height: box } } })
    fireEvent(scroll, 'contentSizeChange', 400, content)
  })
  return screen.getByTestId('sheet-scroll')
}

async function scrollTo(y: number) {
  await act(async () => {
    fireEvent.scroll(screen.getByTestId('sheet-scroll'), { nativeEvent: { contentOffset: { x: 0, y }, contentSize: { width: 400, height: 0 }, layoutMeasurement: { width: 400, height: 0 } } })
  })
}

describe('Sheet body scrolls (D7c)', () => {
  it('20 profiles: the body scrolls, the bottom fade shows until the end, and the last row is reached and pressed', async () => {
    const c = chats(20)
    await render(<ProfilePicker chats={c} mode="new" onClose={jest.fn()} />)
    // Title and grabber stay outside the scroller.
    const scroll = await layout(600, 20 * 64)
    expect(screen.getByText('New chat with')).toBeTruthy()
    expect(scroll.props.scrollEnabled).toBe(true)
    expect(screen.getByTestId('canvas-fade-bottom', { includeHiddenElements: true })).toBeTruthy()
    await scrollTo(20 * 64 - 600)
    expect(screen.queryByTestId('canvas-fade-bottom', { includeHiddenElements: true })).toBeNull()
    await fireEvent.press(screen.getByTestId('new-profile-agent20'))
    expect(c.newChat).toHaveBeenCalledWith('agent20')
  })

  it('a short sheet does not scroll and has no fade', async () => {
    await render(
      <Sheet visible onClose={jest.fn()} title="Attach">
        <SheetRow label="Take photo" onPress={jest.fn()} />
        <SheetRow label="Choose file" onPress={jest.fn()} />
      </Sheet>
    )
    const scroll = await layout(112, 112)
    expect(scroll.props.scrollEnabled).toBe(false)
    expect(screen.queryByTestId('canvas-fade-bottom', { includeHiddenElements: true })).toBeNull()
  })

  it('the fixed header sits outside the scroller; scroll={false} leaves the body to its own list', async () => {
    await render(
      <Sheet visible onClose={jest.fn()} title="T" header={<Text testID="fixed">search</Text>}>
        <Text testID="inside">row</Text>
      </Sheet>
    )
    const scroll = screen.getByTestId('sheet-scroll')
    const within = (id: string) => {
      let n = screen.getByTestId(id)
      while (n.parent && n !== scroll) n = n.parent
      return n === scroll
    }
    expect(within('inside')).toBe(true)
    expect(within('fixed')).toBe(false)
    await render(
      <Sheet visible onClose={jest.fn()} title="T" scroll={false}>
        <Text>row</Text>
      </Sheet>
    )
    expect(screen.queryByTestId('sheet-scroll')).toBeNull()
  })
})

describe('Profile picker search (D7c: more than 8 profiles)', () => {
  it('no search field with 8 profiles', async () => {
    await render(<ProfilePicker chats={chats(8)} mode="new" onClose={jest.fn()} />)
    expect(screen.queryByTestId('picker-search')).toBeNull()
  })

  it('with 9 or more, a search field filters by name, profile and description', async () => {
    await render(<ProfilePicker chats={chats(20)} mode="new" onClose={jest.fn()} />)
    const search = screen.getByLabelText('Search agents')
    await fireEvent.changeText(search, 'agent 1')
    // "Agent 1", "Agent 10".."Agent 19".
    expect(screen.getAllByLabelText(/^New chat with Agent/)).toHaveLength(11)
    await fireEvent.changeText(search, 'budgets')
    expect(screen.getAllByLabelText(/^New chat with Agent/).map((n) => n.props.accessibilityLabel)).toEqual(['New chat with Agent 7'])
    await fireEvent.changeText(search, 'agent15')
    expect(screen.getAllByLabelText(/^New chat with Agent/).map((n) => n.props.accessibilityLabel)).toEqual(['New chat with Agent 15'])
    await fireEvent.changeText(search, 'nobody')
    expect(screen.getByText('No agents match “nobody”.')).toBeTruthy()
  })

  it('"Show chats from" searches too; All agents hides while a query is typed', async () => {
    const c = chats(12)
    await render(<ProfilePicker chats={c} mode="filter" onClose={jest.fn()} />)
    expect(screen.getByText('All agents')).toBeTruthy()
    await fireEvent.changeText(screen.getByLabelText('Search agents'), '12')
    expect(screen.queryByText('All agents')).toBeNull()
    await fireEvent.press(screen.getByTestId('filter-profile-agent12'))
    expect(c.setFilter).toHaveBeenCalledWith('agent12')
  })

  it('closing clears the query', async () => {
    const onClose = jest.fn()
    await render(<ProfilePicker chats={chats(12)} mode="new" onClose={onClose} />)
    await fireEvent.changeText(screen.getByLabelText('Search agents'), 'zzz')
    await fireEvent.press(screen.getByLabelText('Close sheet'))
    expect(onClose).toHaveBeenCalled()
    expect(screen.getByLabelText('Search agents').props.value).toBe('')
  })
})
