/**
 * D3d step 1: where the NavCapsule shows, the content pads with useNavCapsuleInset().
 *
 * The chat list lives on Home (a tab root), which pads with the inset (tab-insets.test.tsx). The
 * chat transcript and the media viewer are root Stack screens pushed over the tabs, so the capsule
 * never draws on them: the composer and the viewer own the bottom edge and pad the device safe area
 * instead. This pins that routing, so moving either screen under (tabs) fails here and forces the
 * inset to be added.
 */
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'

const APP = join(__dirname, '../../app')
const read = (p: string) => readFileSync(join(APP, p), 'utf8')

describe('NavCapsule routes (D3d)', () => {
  it('Home, which carries the chat list, is a tab and pads with the capsule inset', () => {
    expect(existsSync(join(APP, '(tabs)/home.tsx'))).toBe(true)
    expect(read('(tabs)/home.tsx')).toMatch(/useNavCapsuleInset\(\)/)
  })

  it('the transcript and the media viewer are root Stack screens, outside the capsule', () => {
    expect(existsSync(join(APP, '(tabs)/chat'))).toBe(false)
    expect(existsSync(join(APP, '(tabs)/media'))).toBe(false)
    const root = read('_layout.tsx')
    expect(root).toMatch(/name="chat\/\[backend\]\/\[session\]"/)
    expect(root).toMatch(/name="media\/\[backend\]\/\[session\]"/)
  })

  it('the transcript pads the bottom safe area itself (the composer owns the bottom edge)', () => {
    expect(read('chat/[backend]/[session].tsx')).toMatch(/edges=\{\['bottom', 'left', 'right'\]\}/)
  })
})
