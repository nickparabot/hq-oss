/**
 * A3.1 (Kuda, Galaxy S26 Ultra: "the keyboard goes on top of the text"). Android is edge-to-edge
 * on SDK 58, so the window no longer shrinks for the keyboard and React Native's own
 * KeyboardAvoidingView, with no offset for the Stack header, padded too little. The fix:
 * react-native-keyboard-controller (KeyboardProvider at the root, its KeyboardAvoidingView with
 * automaticOffset on the chat, KeyboardAwareScrollView on the pairing forms). Real keyboard
 * motion can't run in Jest: the on-device checklist in the PR covers it. These tests pin the wiring.
 */
import fs from 'node:fs'
import path from 'node:path'

import { render, screen } from '@testing-library/react-native'

import appConfig from '../../app.config'
import PairStart from '../../app/pair/index'

jest.mock('react-native-safe-area-context', () => {
  const { View } = jest.requireActual('react-native')
  return { SafeAreaView: View, useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }
})
jest.mock('expo-router', () => ({ router: { push: jest.fn(), replace: jest.fn() } }))

const ROOT = path.resolve(__dirname, '../..')
const read = (f: string) => fs.readFileSync(path.join(ROOT, f), 'utf8')

describe('A3.1 keyboard wiring', () => {
  it('the root layout wraps every screen in KeyboardProvider', () => {
    const layout = read('app/_layout.tsx')
    expect(layout).toMatch(/import \{ KeyboardProvider \} from 'react-native-keyboard-controller'/)
    const open = layout.indexOf('<KeyboardProvider>')
    expect(open).toBeGreaterThan(-1)
    expect(open).toBeLessThan(layout.indexOf('<Stack'))
    expect(layout.indexOf('</KeyboardProvider>')).toBeGreaterThan(layout.indexOf('</Stack>'))
  })

  it('the chat composer sits inside the keyboard-controller KeyboardAvoidingView, with the header measured', () => {
    const chat = read('app/chat/[backend]/[session].tsx')
    expect(chat).toMatch(/import \{ KeyboardAvoidingView \} from 'react-native-keyboard-controller'/)
    expect(chat).toMatch(/<KeyboardAvoidingView behavior="padding" automaticOffset/)
    const kav = chat.indexOf('<KeyboardAvoidingView')
    const end = chat.indexOf('</KeyboardAvoidingView>')
    const list = chat.search(/<FlatList\s+inverted/)
    const input = chat.indexOf('accessibilityLabel="Message"')
    // Transcript (inverted, so it stays pinned to the newest message) and composer both inside.
    expect(list).toBeGreaterThan(-1)
    expect(kav).toBeLessThan(list)
    expect(list).toBeLessThan(input)
    expect(input).toBeLessThan(end)
  })

  it('no screen uses React Native\'s KeyboardAvoidingView', () => {
    for (const f of ['app/chat/[backend]/[session].tsx', 'app/pair/index.tsx', 'app/pair/confirm.tsx']) {
      expect([f, /KeyboardAvoidingView[^']*\} from 'react-native'/.test(read(f))]).toEqual([f, false])
    }
  })

  it('Android keeps adjustResize', () => {
    const cfg = appConfig({ config: {} } as never)
    expect(cfg.android?.softwareKeyboardLayoutMode).toBe('resize')
  })

  it('the pairing form scrolls the focused field above the keyboard', async () => {
    await render(<PairStart />)
    // KeyboardAwareScrollView (mocked as a ScrollView in Jest) holds the form.
    expect(read('app/pair/index.tsx')).toMatch(/<KeyboardAwareScrollView[^>]*bottomOffset=/)
    expect(read('app/pair/confirm.tsx')).toMatch(/<KeyboardAwareScrollView[^>]*bottomOffset=/)
    expect(screen.getByRole('button', { name: 'Type the code instead' })).toBeTruthy()
  })
})
