import { fireEvent, render, screen } from '@testing-library/react-native'
import fs from 'fs'
import path from 'path'

import { PrimitivesShowcase } from './primitives-showcase'

jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }))
jest.mock('expo-router', () => ({ Redirect: () => null }))

describe('D1 primitives showcase (QA fixture)', () => {
  it('renders every primitive in both themes, and the segmented control works in each', async () => {
    await render(<PrimitivesShowcase />)
    for (const scheme of ['light', 'dark']) expect(screen.getByTestId(`primitives-${scheme}`)).toBeTruthy()
    expect(screen.getAllByLabelText('Linus, Working on D1')).toHaveLength(2)
    expect(screen.getAllByRole('tab', { name: 'Home' })).toHaveLength(2)
    expect(screen.getAllByRole('button', { name: 'Deny' })).toHaveLength(2)
    expect(screen.getAllByText('Card archived.')).toHaveLength(2)
    await fireEvent.press(screen.getByTestId('seg-light-done'))
    expect(screen.getByTestId('seg-light-done').props.accessibilityState).toEqual({ selected: true })
    expect(screen.getByTestId('seg-dark-done').props.accessibilityState).toEqual({ selected: false })
  })

  it('the route is dev-only (same gate as the D0 gallery)', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../../app/dev/primitives.tsx'), 'utf8')
    expect(src).toMatch(/devGalleryEnabled\(variant/)
    expect(src).toMatch(/<Redirect href="\/" \/>/)
  })
})

describe('README A9 / PRD v1.3 §4: Home, Board and Briefs never appear or disappear', () => {
  it('the tab layout has no conditional href and draws the NavCapsule', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../../app/(tabs)/_layout.tsx'), 'utf8')
    expect(src).not.toMatch(/href:/)
    expect(src).toMatch(/tabBar=\{tabBar\}/)
    expect(src).toMatch(/NavCapsuleTabBar/)
    // D2: Inbox and Chats merged into Home; More moved into the backends sheet.
    for (const name of ['home', 'board', 'ops']) expect(src).toContain(`name="${name}"`)
    for (const gone of ['inbox', 'chats', 'more']) expect(src).not.toContain(`name="${gone}"`)
    // D2.1: the Board icon is Lucide square-kanban (plain kanban read as stray bars); scenes are not
    // padded by the layout, each tab's scroll view takes the capsule inset (src/home/tab-insets.test.tsx).
    expect(src).toContain("board: 'squareKanban'")
    expect(src).not.toMatch(/paddingBottom/)
  })
})
