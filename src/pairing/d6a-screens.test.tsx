/**
 * Slice D6a (welcome and pairing re-skin). Behaviour is frozen; these pin the new visual
 * structure and prove the additions are inert:
 *  - the welcome screen's one primary action, the "How pairing works" sheet, and Diagnostics and
 *    About under their old accessible names;
 *  - backends that are paired but not active still list, with Pair another;
 *  - the confirm screen's key, set large in four groups, keeps its accessible name, and the
 *    match / no-match pills are guidance only (no request, no record or key change).
 *
 * D7 adds: the key in numbered rows (1 2 / 3 4), quiet compact pills, Cancel pairing at text
 * weight (distinct from No match), the spinner track, and the two pre-existing gaps from Security's
 * D6a read (t_8465b7de): N-2 the 18-character Continue gate, N-3 no swipe-back on confirm.
 */
import { act, fireEvent, render, screen } from '@testing-library/react-native'

import { createSoftDeviceKey, type SoftDeviceKey } from '../testing/soft-device-key'
import { holdPairing } from './pending'
import { parsePairingUri } from './protocol'
import { readFileSync } from 'fs'
import { join } from 'path'

import Home from '../../app/index'
import { fitFace } from '../ui/welcome'
import PairStart from '../../app/pair/index'
import PairConfirm, { keyRows } from '../../app/pair/confirm'
import { backendStore } from '../backends'
import type { BackendRecord } from '../backends/store'

const mockKeys: { current: SoftDeviceKey } = { current: createSoftDeviceKey() }
const mockRouter = { replace: jest.fn(), push: jest.fn(), back: jest.fn() }

jest.mock('../platform/device-key', () => {
  const actual = jest.requireActual('./key-api')
  const proxy = new Proxy({}, { get: (_t, prop: string) => (mockKeys.current as unknown as Record<string, unknown>)[prop] })
  return { ...actual, hardwareDeviceKey: proxy }
})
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
    Redirect: ({ href }: { href: string }) => {
      const { Text } = jest.requireActual('react-native')
      return <Text>{`redirect:${href}`}</Text>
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

const ORIGIN = 'https://hq-dev.ourhost.example'

function reply(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, headers: { get: () => null }, text: async () => JSON.stringify(body) }
}

let fetchMock: jest.Mock
beforeEach(async () => {
  mockKeys.current = createSoftDeviceKey()
  mockRouter.replace.mockReset()
  mockRouter.push.mockReset()
  for (const r of await backendStore.list()) await backendStore.remove(r.id)
  fetchMock = jest.fn(async () => reply(200, {}))
  globalThis.fetch = fetchMock as unknown as typeof fetch
})

describe('welcome (no backend)', () => {
  it('frames the wordmark, leads with Pair a backend, and sets hermes hq pair in mono', async () => {
    await render(<Home />)
    expect(await screen.findByTestId('welcome')).toBeTruthy()
    expect(screen.getByRole('header', { name: 'HQ' })).toBeTruthy()
    expect(screen.getByText('Your agents, in your pocket.')).toBeTruthy()
    expect(screen.getByText('Decide, approve and steer from anywhere.')).toBeTruthy()
    expect(screen.getByText('hermes hq pair').props.style).toMatchObject({ fontFamily: 'JetBrainsMono_400Regular' })
    // The agent family is decoration: hidden from accessibility, no avatar names exposed.
    expect(screen.queryByLabelText(/^Nick|^Linus|^Meredith/)).toBeNull()
    await fireEvent.press(screen.getByRole('button', { name: 'Pair a backend' }))
    expect(mockRouter.push).toHaveBeenCalledWith('/pair')
  })

  it('How pairing works opens a sheet with the steps, the command in mono', async () => {
    await render(<Home />)
    await fireEvent.press(await screen.findByRole('button', { name: 'How pairing works' }))
    expect(await screen.findByTestId('how-pairing-works')).toBeTruthy()
    expect(screen.getByRole('header', { name: 'How pairing works' })).toBeTruthy()
    expect(screen.getByLabelText(/^Step 1\. Start pairing on your computer\. Run hermes hq pair\./)).toBeTruthy()
    expect(screen.getByLabelText(/^Step 4\. Approve the phone on your computer\..*answer y/)).toBeTruthy()
  })

  it('Diagnostics and About keep their accessible names and routes', async () => {
    await render(<Home />)
    await fireEvent.press(await screen.findByRole('button', { name: 'Diagnostics' }))
    await fireEvent.press(screen.getByRole('button', { name: 'About' }))
    expect(mockRouter.push.mock.calls).toEqual([['/diagnostics'], ['/about']])
  })
})

describe('paired but not active', () => {
  it('lists the backend with its status and offers Pair another backend', async () => {
    const rec: BackendRecord = {
      id: 'b1',
      origin: ORIGIN,
      deviceId: 'd1',
      label: 'Kuda S26',
      name: 'Kuda S26',
      profile: '',
      status: 'pending',
      pairedAt: 1,
      fingerprint: 'aaaa:bbbb:cccc:dddd',
      securityLevel: 'tee',
      approvalKey: true
    }
    await backendStore.put(rec)
    await render(<Home />)
    await fireEvent.press(await screen.findByRole('button', { name: 'hq-dev.ourhost.example, pending' }))
    expect(mockRouter.push).toHaveBeenCalledWith({ pathname: '/backend/[id]', params: { id: 'b1' } })
    expect(screen.getByText('Waiting for confirmation')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Pair another backend' })).toBeTruthy()
    expect(screen.queryByTestId('welcome')).toBeNull()
  })

  it('an active backend still redirects to Home (AC-21)', async () => {
    await backendStore.put({ id: 'b2', origin: ORIGIN, deviceId: 'd2', label: 'x', name: 'x', profile: '', status: 'active', pairedAt: 1, fingerprint: '', securityLevel: 'tee', approvalKey: true })
    await render(<Home />)
    expect(await screen.findByText('redirect:/home')).toBeTruthy()
  })
})

describe('confirm: the key and the match pills', () => {
  async function pending() {
    holdPairing(parsePairingUri(`hq-pair:v1?b=${encodeURIComponent(ORIGIN)}&id=ABCD1234&s=${'A'.repeat(43)}`))
    fetchMock.mockImplementation(async (url: string) =>
      url.endsWith('/pair/redeem') ? reply(201, { device_id: 'd_new', status: 'pending', label: 'Kuda', profile: '', backend_origin: ORIGIN }) : reply(401, { error: 'pending' })
    )
    jest.useFakeTimers()
    const view = await render(<PairConfirm />)
    await fireEvent.press(screen.getByText('Pair with fingerprint'))
    expect(await screen.findByText('Confirm this phone on your computer')).toBeTruthy()
    return view
  }

  afterEach(() => jest.useRealTimers())

  it('shows the fingerprint in four mono groups under its old accessible name', async () => {
    const view = await pending()
    const [rec] = await backendStore.list()
    const groups = rec.fingerprint.split(':')
    expect(groups).toHaveLength(4)
    expect(screen.getByLabelText(`This phone's key: ${rec.fingerprint}`)).toBeTruthy()
    for (const g of groups) expect(screen.getByText(g).props.style).toMatchObject({ fontFamily: 'JetBrainsMono_400Regular', fontSize: 30 })
    expect(screen.getByLabelText(/^Key protection: /)).toBeTruthy()
    await act(async () => view.unmount())
  })

  it.each([
    // D7: "It matches" confirms in one line; the copy changed from "Answer y …" to "Then answer y …".
    ['The key matches', /^Then answer y in the terminal\.$/],
    ["The key doesn't match", /Answer n in the terminal/]
  ])('%s: guidance only, nothing sent, nothing removed, still waiting', async (pill, guidance) => {
    const view = await pending()
    // Timers are fake, so the activation poll is parked: any new request would come from the pill.
    const before = { records: (await backendStore.list()).length, keys: mockKeys.current.entries.size, calls: fetchMock.mock.calls.length }
    await fireEvent.press(screen.getByRole('button', { name: pill }))
    expect(screen.getByText(guidance)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'The key matches' })).toBeNull()
    expect({ records: (await backendStore.list()).length, keys: mockKeys.current.entries.size, calls: fetchMock.mock.calls.length }).toEqual(before)
    expect(mockRouter.replace).not.toHaveBeenCalled()
    expect(screen.getByText('Waiting for confirmation (up to 5 minutes)')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Cancel pairing' })).toBeTruthy()
    await act(async () => view.unmount())
  })
})

describe('D7: confirm layout (display only)', () => {
  it('splits the key into numbered rows read 1 2 / 3 4', () => {
    expect(keyRows('aaaa:bbbb:cccc:dddd')).toEqual([
      ['aaaa', 'bbbb'],
      ['cccc', 'dddd']
    ])
  })

  async function pending() {
    holdPairing(parsePairingUri(`hq-pair:v1?b=${encodeURIComponent(ORIGIN)}&id=ABCD1234&s=${'A'.repeat(43)}`))
    fetchMock.mockImplementation(async (url: string) =>
      url.endsWith('/pair/redeem') ? reply(201, { device_id: 'd_new', status: 'pending', label: 'Kuda', profile: '', backend_origin: ORIGIN }) : reply(401, { error: 'pending' })
    )
    jest.useFakeTimers()
    const view = await render(<PairConfirm />)
    await fireEvent.press(screen.getByText('Pair with fingerprint'))
    expect(await screen.findByText('Confirm this phone on your computer')).toBeTruthy()
    return view
  }

  afterEach(() => jest.useRealTimers())

  it('numbers the groups, keeps the pills quiet, and sets Cancel pairing apart from No match', async () => {
    const view = await pending()
    const [rec] = await backendStore.list()
    const rows = screen.getAllByTestId('pair-key-row')
    expect(rows).toHaveLength(2)
    for (const n of ['1', '2', '3', '4']) expect(screen.getByText(n)).toBeTruthy()
    expect(screen.getByText(rec.fingerprint.split(':')[2]).props.style).toMatchObject({ fontSize: 30 })
    // The lede no longer tells the user to answer: that comes only after the self-check.
    expect(screen.queryByText(/then answer\s+y\./)).toBeNull()
    // Guidance pills are compact (48 dp) grey pills, not the 56 dp ink primary.
    const flat = (id: string) => Object.assign({}, ...[screen.getByTestId(id).props.style].flat(3).filter(Boolean))
    expect(flat('key-match')).toMatchObject({ minHeight: 48 })
    expect(flat('key-match').backgroundColor).not.toBe('#111111')
    expect(flat('key-mismatch')).toMatchObject({ minHeight: 48 })
    // Cancel pairing: text weight (no fill), still a 48 dp target; No match keeps its grey fill.
    const cancel = Object.assign({}, ...[screen.getByRole('button', { name: 'Cancel pairing' }).props.style].flat(3).filter(Boolean))
    expect(cancel.backgroundColor).toBeUndefined()
    expect(cancel.minHeight).toBe(48)
    expect(flat('key-mismatch').backgroundColor).toBeDefined()
    // The wait spinner draws its track.
    expect(screen.getByTestId('spinner-track', { includeHiddenElements: true }).props.strokeOpacity).toBeGreaterThan(0)
    // Visible copy uses curly apostrophes; the accessible names are unchanged.
    expect(screen.getByText('This phone’s key')).toBeTruthy()
    expect(screen.getByLabelText(`This phone's key: ${rec.fingerprint}`)).toBeTruthy()
    await fireEvent.press(screen.getByRole('button', { name: "The key doesn't match" }))
    expect(screen.getByText(/^Don’t approve it\./)).toBeTruthy()
    await act(async () => view.unmount())
  })

  it('"It matches" confirms visually with one line, and changes nothing', async () => {
    const view = await pending()
    await fireEvent.press(screen.getByRole('button', { name: 'The key matches' }))
    expect(screen.getByText('It matches')).toBeTruthy()
    expect(screen.getByText('Then answer y in the terminal.')).toBeTruthy()
    expect(mockRouter.replace).not.toHaveBeenCalled()
    await act(async () => view.unmount())
  })
})

describe('Security D6a N-items (t_8465b7de)', () => {
  it('N-2: Continue stays disabled until the typed code has 18 characters (separators ignored)', async () => {
    await render(<PairStart />)
    await fireEvent.press(screen.getByRole('button', { name: 'Type the code instead' }))
    await fireEvent.changeText(screen.getByLabelText('Backend address'), ORIGIN)
    const cont = () => screen.getByRole('button', { name: 'Continue' })
    await fireEvent.changeText(screen.getByLabelText('Pairing code'), 'ABCD1234-EFGH5-JK67')
    expect(cont().props.accessibilityState).toMatchObject({ disabled: true })
    await fireEvent.press(cont())
    expect(mockRouter.push).not.toHaveBeenCalled()
    // 17 real characters padded with separators is still 17.
    await fireEvent.changeText(screen.getByLabelText('Pairing code'), ' ABCD1234--EFGH5-JK67 ')
    expect(cont().props.accessibilityState).toMatchObject({ disabled: true })
    await fireEvent.changeText(screen.getByLabelText('Pairing code'), 'ABCD1234-EFGH5-JK678')
    expect(cont().props.accessibilityState).toMatchObject({ disabled: false })
    await fireEvent.press(cont())
    expect(mockRouter.push).toHaveBeenCalledWith('/pair/confirm')
  })

  it('N-3: the confirm screen turns off the swipe-back gesture', () => {
    const layout = readFileSync(join(__dirname, '../../app/_layout.tsx'), 'utf8')
    const line = layout.split('\n').find((l) => l.includes('name="pair/confirm"'))
    expect(line).toBeDefined()
    expect(line).toMatch(/gestureEnabled:\s*false/)
    // Only the confirm screen: the other pairing screens can swipe back.
    for (const other of ['pair/index', 'pair/scan']) expect(layout.split('\n').find((l) => l.includes(`name="${other}"`))).not.toMatch(/gestureEnabled/)
  })
})

describe('D7: welcome faces fit their band', () => {
  const face = { profile: 'eileen', size: 96, rotate: 8, y: 0.75, right: -30 }
  it.each([60, 83, 131, 200, 400])('a %s dp band never cuts a face flat at its top or bottom', (h) => {
    const fit = fitFace(face, h)
    if (!fit) return
    const extent = fit.size * (Math.abs(Math.cos((8 * Math.PI) / 180)) + Math.abs(Math.sin((8 * Math.PI) / 180)))
    const overhang = (extent - fit.size) / 2
    expect(fit.top - overhang).toBeGreaterThanOrEqual(-0.001)
    expect(fit.top + fit.size + overhang).toBeLessThanOrEqual(h + 0.001)
    expect(fit.size).toBeLessThanOrEqual(96)
  })
  it('leaves a face out rather than shrink it to a smudge', () => {
    expect(fitFace(face, 30)).toBeNull()
    expect(fitFace(face, 400)).toMatchObject({ size: 96 })
  })
})
