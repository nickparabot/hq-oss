/**
 * Backend capsule and backends sheet (slice D2, PRD v1.3 §4, AC-8). The sheet replaces the More
 * tab: backends with status and waiting counts, Pair another, then This phone. Every link More had
 * still reaches the same route; only the entry point moved.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native'
import { StyleSheet } from 'react-native'

import { backendStore, registry, selection } from '../backends'
import { opsFeatures } from '../backends/registry'
import type { BackendRecord } from '../backends/store'
import { BackendCapsule, BackendsSheet, phoneLinks } from './backend-switcher'
import { colors, space } from './theme'

const mockRouter = { replace: jest.fn(), push: jest.fn(), back: jest.fn() }

jest.mock('react-native-safe-area-context', () => {
  const { View } = jest.requireActual('react-native')
  return { SafeAreaView: View, useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }
})
jest.mock('expo-router', () => {
  const { useEffect } = jest.requireActual('react')
  return {
    get router() {
      return mockRouter
    },
    useLocalSearchParams: () => ({}),
    useFocusEffect: (cb: () => void) => useEffect(cb, [cb])
  }
})
jest.mock('expo-secure-store', () => {
  const mem = new Map<string, string>()
  return {
    getItemAsync: async (k: string) => mem.get(k) ?? null,
    setItemAsync: async (k: string, v: string) => void mem.set(k, v),
    deleteItemAsync: async (k: string) => void mem.delete(k)
  }
})
jest.mock('../backends', () => ({ ...jest.requireActual('../backends'), refreshBackends: jest.fn(async () => undefined) }))

const rec = (id: string, origin: string, status: BackendRecord['status'] = 'active'): BackendRecord => ({
  id,
  origin,
  deviceId: `dev-${id}`,
  label: 'Kuda S26',
  name: 'Kuda S26',
  profile: '',
  status,
  pairedAt: 1,
  fingerprint: 'aaaa:bbbb:cccc:dddd',
  securityLevel: 'tee',
  approvalKey: true
})

type Node = { props?: any; children?: (Node | string)[] }
function descendants(n: Node): Node[] {
  const out: Node[] = []
  for (const c of n.children ?? []) {
    if (typeof c === 'string') continue
    out.push(c, ...descendants(c))
  }
  return out
}

/** The rooms line's text, flattened style and line budget, read from its testID. */
function roomsLineOf(id: string): { text: string; color: unknown; fontSize: number | undefined; numberOfLines: number | undefined; parent: { props?: any } | null } {
  const node = screen.getByTestId(`backend-rooms-${id}`)
  const style = StyleSheet.flatten(node.props.style) as { color?: string; fontSize?: number }
  const kids: unknown = node.props.children
  return {
    text: Array.isArray(kids) ? kids.join('') : String(kids),
    color: style.color,
    fontSize: style.fontSize,
    numberOfLines: node.props.numberOfLines,
    parent: node.parent
  }
}

const a = rec('aaaaaaaaaaaaaaaa', 'https://hq.agentbox.example')
const b = rec('bbbbbbbbbbbbbbbb', 'https://hq.visa.example')

beforeEach(async () => {
  mockRouter.push.mockClear()
  await backendStore.put(a)
  await backendStore.put(b)
  registry.patch(b.id, { waiting: 2, reach: 'offline', lastSeen: Date.now() - 5 * 60_000 })
})

describe('phoneLinks (This phone)', () => {
  it('keeps every More link and adds App lock and Devices', () => {
    expect(phoneLinks(a.id).map((l) => l.label)).toEqual(['Notifications', 'Settings', 'App lock', 'Devices', 'Diagnostics', 'About and licences'])
    const routes = phoneLinks(a.id).map((l) => {
      mockRouter.push.mockClear()
      l.go()
      return mockRouter.push.mock.calls[0][0]
    })
    expect(routes).toEqual(['/notifications', '/settings', '/settings', { pathname: '/backend/[id]/devices', params: { id: a.id } }, '/diagnostics', '/about'])
  })
})

describe('BackendCapsule', () => {
  it('puts the status in its name (never colour alone) and opens the sheet', async () => {
    await render(<BackendCapsule record={a} all={[a, b]} link="open" />)
    const cap = screen.getByRole('button', { name: /^Backend .+, Connected\. Switch backend$/ })
    expect(screen.getByTestId('backend-capsule-connected')).toBeTruthy()
    await fireEvent.press(cap)
    await waitFor(() => expect(screen.getByTestId('pair-another')).toBeTruthy())
  })
})

describe('BackendsSheet', () => {
  it('lists backends with status and waiting count, selects one, opens details, pairs another', async () => {
    const onClose = jest.fn()
    await render(<BackendsSheet visible onClose={onClose} selected={a} link="open" />)
    await waitFor(() => expect(screen.getByTestId(`switch-${b.id}`)).toBeTruthy())
    const selected = screen.getByTestId(`switch-${a.id}`)
    expect(selected.props.accessibilityLabel).toMatch(/Connected, selected$/)
    const other = screen.getByTestId(`switch-${b.id}`)
    expect(other.props.accessibilityLabel).toMatch(/Offline, last seen 5 min ago, 2 waiting$/)
    expect(screen.getByText('2 waiting')).toBeTruthy()

    await fireEvent.press(other)
    expect(selection.current()).toBe(b.id)
    expect(onClose).toHaveBeenCalled()

    // D2.1: the selected row has no details circle; tapping it opens its details.
    await fireEvent.press(screen.getByTestId(`backend-detail-${b.id}`))
    expect(mockRouter.push).toHaveBeenLastCalledWith({ pathname: '/backend/[id]', params: { id: b.id } })
    await fireEvent.press(selected)
    expect(mockRouter.push).toHaveBeenLastCalledWith({ pathname: '/backend/[id]', params: { id: a.id } })

    await fireEvent.press(screen.getByTestId('pair-another'))
    expect(mockRouter.push).toHaveBeenLastCalledWith('/pair')

    expect(screen.getByRole('header', { name: 'This phone' })).toBeTruthy()
    for (const label of ['Notifications', 'Settings', 'App lock', 'Devices', 'Diagnostics', 'About and licences']) expect(screen.getByRole('button', { name: label })).toBeTruthy()
    await fireEvent.press(screen.getByRole('button', { name: 'About and licences' }))
    expect(mockRouter.push).toHaveBeenLastCalledWith('/about')
  })

  it('a revoked backend opens its detail instead of becoming the selection', async () => {
    const r = rec('cccccccccccccccc', 'https://hq.old.example', 'revoked')
    await backendStore.put(r)
    await render(<BackendsSheet visible onClose={jest.fn()} selected={a} link="open" />)
    await waitFor(() => expect(screen.getByTestId(`switch-${r.id}`)).toBeTruthy())
    expect(screen.getByTestId(`switch-${r.id}`).props.accessibilityLabel).toMatch(/Removed this phone/)
    await fireEvent.press(screen.getByTestId(`switch-${r.id}`))
    expect(mockRouter.push).toHaveBeenLastCalledWith({ pathname: '/backend/[id]', params: { id: r.id } })
    expect(selection.current()).not.toBe(r.id)
  })

  it('D2.1: one colour dot and a one-line status per row, check only on the selected row, rows on the surface grey, revoked row faded', async () => {
    const r = rec('cccccccccccccccc', 'https://hq.old.example', 'revoked')
    await backendStore.put(r)
    await render(<BackendsSheet visible onClose={jest.fn()} selected={a} link="open" />)
    await waitFor(() => expect(screen.getByTestId(`switch-${r.id}`)).toBeTruthy())
    const ink = colors.light

    // Selected: the ink check, no chevron circle. Others: the details circle, no check.
    expect(screen.getByTestId(`backend-selected-${a.id}`)).toBeTruthy()
    expect(screen.queryByTestId(`backend-detail-${a.id}`)).toBeNull()
    expect(screen.getByTestId(`backend-detail-${b.id}`)).toBeTruthy()
    expect(screen.queryByTestId(`backend-selected-${b.id}`)).toBeNull()

    for (const x of [a, b, r]) {
      const row = screen.getByTestId(`switch-${x.id}`)
      // One dot per row: the backend colour (a single 14 dp round View), no status dot beside the text.
      // The 44 dp details circle is a button inside the row, not a status dot, so it is excluded.
      const views = descendants(row).map((n) => StyleSheet.flatten(n.props?.style) ?? {})
      const round = views.filter((st) => typeof st.width === 'number' && st.width === st.height && st.borderRadius === st.width / 2 && st.backgroundColor)
      const dots = round.filter((st) => st.width === 14)
      expect(dots).toHaveLength(1)
      expect(round.filter((st) => st.width !== 14).every((st) => st.width === 44)).toBe(true)
      // Status as text, one line.
      expect(screen.getByTestId(`backend-status-${x.id}`).props.numberOfLines).toBe(1)
    }
    const cardOf = (id: string) => {
      let n = screen.getByTestId(`switch-${id}`).parent
      while (n && StyleSheet.flatten(n.props.style)?.backgroundColor === undefined) n = n.parent
      return StyleSheet.flatten(n?.props.style)
    }
    expect(cardOf(a.id).backgroundColor).toBe(ink.surface)
    expect(cardOf(b.id).backgroundColor).not.toBe(ink.float)

    // The removed row is de-emphasised: ink-3 name and status; active rows keep ink / ink-2.
    expect(StyleSheet.flatten(screen.getByTestId(`backend-status-${r.id}`).props.style).color).toBe(ink.ink3)
    expect(StyleSheet.flatten(screen.getByText('hq.old.example').props.style).color).toBe(ink.ink3)
    expect(StyleSheet.flatten(screen.getByTestId(`backend-status-${b.id}`).props.style).color).toBe(ink.ink2)
  })

  it('C-6: gap ink (the "couldn\'t be read" ink) for an unreadable flag, never the calm or off ink', async () => {
    registry.patch(b.id, { ops: opsFeatures({ features: { rooms: { needs_you: false, reason: 'unreadable' } } }) })
    await render(<BackendsSheet visible onClose={jest.fn()} selected={a} link="open" />)
    await waitFor(() => expect(screen.getByTestId(`switch-${b.id}`)).toBeTruthy())
    const line = roomsLineOf(b.id)
    expect(line.text).toBe("Couldn't tell whether rooms are available here")
    expect(line.color).toBe(colors.light.waitingInk)
    expect(line.color).not.toBe(colors.light.ink2)
    expect(line.color).not.toBe(colors.light.ok)
    // A smaller step than the status line above it.
    expect(line.fontSize).toBe(13)
  })

  it('C-6: a backend the phone could not ask also reads as a gap, not as off', async () => {
    registry.patch(b.id, { ops: null })
    await render(<BackendsSheet visible onClose={jest.fn()} selected={a} link="open" />)
    await waitFor(() => expect(screen.getByTestId(`switch-${b.id}`)).toBeTruthy())
    expect(roomsLineOf(b.id).text).toBe("Couldn't tell whether rooms are available here")
  })

  it('C-6: an off flag reads in the calm ink; an on flag reads "Rooms: on" in the ok ink', async () => {
    registry.patch(b.id, { ops: opsFeatures({ features: { rooms: { needs_you: false, reason: 'connector_disabled' } } }) })
    await render(<BackendsSheet visible onClose={jest.fn()} selected={a} link="open" />)
    await waitFor(() => expect(screen.getByTestId(`switch-${b.id}`)).toBeTruthy())
    expect(roomsLineOf(b.id).text).toBe('Rooms off — turned off for this backend')
    expect(roomsLineOf(b.id).color).toBe(colors.light.ink2)
  })

  it('C-6: the line is ALWAYS present — with rooms on it still says so', async () => {
    registry.patch(b.id, { ops: opsFeatures({ features: { rooms: { needs_you: true, reason: 'on' } } }) })
    await render(<BackendsSheet visible onClose={jest.fn()} selected={a} link="open" />)
    await waitFor(() => expect(screen.getByTestId(`switch-${b.id}`)).toBeTruthy())
    expect(roomsLineOf(b.id).text).toBe('Rooms: on')
    expect(roomsLineOf(b.id).color).toBe(colors.light.ok)
  })

  it('C-6: the line spans the card content width (not the squeezed column) and gets two lines', async () => {
    // `b` is not the selected row, so it carries the "2 waiting" pill: the narrowest real case.
    registry.patch(b.id, { ops: opsFeatures({ features: { rooms: { needs_you: false, reason: 'migration_pending' } } }) })
    await render(<BackendsSheet visible onClose={jest.fn()} selected={a} link="open" />)
    await waitFor(() => expect(screen.getByTestId(`switch-${b.id}`)).toBeTruthy())
    expect(screen.getByText('2 waiting')).toBeTruthy()

    const line = roomsLineOf(b.id)
    expect(line.text).toBe('Rooms off — this backend is still updating, so rooms will be available shortly')
    expect(line.numberOfLines).toBe(2)
    // A direct child of the row, i.e. of the card: not a sibling of the count pill inside the
    // flex:1 text column that the pill and the details circle squeeze.
    expect(line.parent).toBe(screen.getByTestId(`switch-${b.id}`))
    // Its box starts at the text column (dot 14 + the head's gap) and runs to the card's right
    // padding, so it is never the narrower inner column.
    const style = StyleSheet.flatten(screen.getByTestId(`backend-rooms-${b.id}`).props.style) as { marginLeft?: number; flex?: number; flexShrink?: number }
    expect(style.marginLeft).toBe(14 + space.sm)
    expect(style.flex).toBeUndefined()
  })

  it('C-6: the two-line box clears the longest sentence at 360 dp', () => {
    // Same tokens the sheet uses: the sheet pads by `space.screen` each side, the card by
    // `space.sm` on the right, and the line starts at `space.md` + the 14 dp dot + `space.sm`.
    const perLine = (dp: number) => dp - 2 * space.screen - space.sm - (space.md + 14 + space.sm)
    expect(perLine(320)).toBe(226)
    expect(perLine(360)).toBe(266)
    expect(perLine(412)).toBe(318)
    // Measured in the bundled font (Hanken Grotesk 400 at 13 px, browser text layout): the longest
    // sentence — "…still updating, so rooms will be available shortly" — wraps to two lines from
    // 248 px per line up. 266 clears it by 18 px. At 320 dp (226) that one sentence needs a third
    // line; that is the known 320 dp limit, not something this box claims.
    expect(perLine(360)).toBeGreaterThan(248)
  })

  /**
   * t_db99fa14. The row IS the Pressable and the 44 dp details circle is nested inside it. A
   * Pressable is `accessible` by default, and an accessible view on iOS groups its children into
   * one element — so the circle's own name (`… details: devices and remove`) is never announced
   * there, and on a row whose own tap SELECTS (a usable, unselected one) details is unreachable to
   * a screen reader. The fix keeps the role and the label and exposes details as a custom ACTION
   * on the row (the RN shape for a nested control), which is announced and activatable without a
   * nested element. Touch is unchanged: the card takes the tap, the circle wins inside it.
   */
  it('a11y: the nested details circle is announced as a custom action on the row, and the action opens details', async () => {
    await render(<BackendsSheet visible onClose={jest.fn()} selected={a} link="open" />)
    await waitFor(() => expect(screen.getByTestId(`switch-${b.id}`)).toBeTruthy())
    const row = screen.getByTestId(`switch-${b.id}`)
    const circle = screen.getByTestId(`backend-detail-${b.id}`)

    // The premise this fix answers: the circle is a descendant of a row that is its own
    // accessible button, so on iOS the two group into one element and the circle's name is lost.
    expect(row.props.accessible).toBe(true)
    expect(row.props.accessibilityRole).toBe('button')
    expect(descendants(row)).toContain(circle)
    expect(circle.props.accessibilityLabel).toBe('hq.visa.example details: devices and remove')

    // The row announces the action, named for what it opens.
    expect(row.props.accessibilityActions).toEqual([{ name: 'details', label: 'Open details: devices and remove' }])

    // Activating it opens the details route, and does NOT change the selection (that is the row's
    // tap, not this action) — so a screen reader reaches details without a nested element.
    const before = selection.current()
    mockRouter.push.mockClear()
    await fireEvent(row, 'accessibilityAction', { nativeEvent: { actionName: 'details' } })
    expect(mockRouter.push).toHaveBeenLastCalledWith({ pathname: '/backend/[id]', params: { id: b.id } })
    expect(selection.current()).toBe(before)

    // Touch is unchanged: the row body still takes the tap.
    await fireEvent.press(row)
    expect(selection.current()).toBe(b.id)
  })

  it('a11y: no details action where the row tap already opens details (the selected row and a revoked one)', async () => {
    const r = rec('cccccccccccccccc', 'https://hq.old.example', 'revoked')
    await backendStore.put(r)
    await render(<BackendsSheet visible onClose={jest.fn()} selected={a} link="open" />)
    await waitFor(() => expect(screen.getByTestId(`switch-${r.id}`)).toBeTruthy())

    // The selected row: kept as an accessible button with its own name (a bare `accessible={false}`
    // would drop the announcement entirely), its tap opens details, and the hint says so.
    const selected = screen.getByTestId(`switch-${a.id}`)
    expect(selected.props.accessible).toBe(true)
    expect(selected.props.accessibilityRole).toBe('button')
    expect(selected.props.accessibilityActions).toBeUndefined()
    expect(selected.props.accessibilityHint).toBe('Opens its details: devices and remove')

    // A revoked row: same, and its tap really does open details.
    const revoked = screen.getByTestId(`switch-${r.id}`)
    expect(revoked.props.accessibilityActions).toBeUndefined()
    mockRouter.push.mockClear()
    await fireEvent.press(revoked)
    expect(mockRouter.push).toHaveBeenLastCalledWith({ pathname: '/backend/[id]', params: { id: r.id } })
  })
})
