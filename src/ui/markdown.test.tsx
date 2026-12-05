import { fireEvent, render, screen } from '@testing-library/react-native'

import type { Palette } from './index'
import { Markdown, protectMath, tokenize } from './markdown'

const palette = new Proxy({}, { get: () => '#123456' }) as Palette

describe('markdown tokenize (AC-16, SR-25)', () => {
  it('produces block tokens for GFM', () => {
    const types = tokenize('# Title\n\nSome **bold** text.\n\n- a\n- [x] b\n\n```ts\nconst x = 1\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |\n').map((t) => t.type)
    expect(types).toEqual(expect.arrayContaining(['heading', 'paragraph', 'list', 'code', 'table']))
  })

  it('does not carry tokens from one message into the next (regression: shared Lexer)', () => {
    tokenize('# First message\n\n```sh\nrm\n```')
    const second = tokenize('just text')
    expect(second.map((t) => t.type)).toEqual(['paragraph'])
  })

  it('turns math into monospace code (inline and display), not HTML', () => {
    expect(protectMath('area is $x^2$ here')).toBe('area is `x^2` here')
    expect(protectMath('see \\(a+b\\)')).toBe('see `a+b`')
    expect(protectMath('$$\nE = mc^2\n$$')).toContain('```math\nE = mc^2\n```')
    expect(protectMath('\\[ y \\]')).toContain('```math\ny\n```')
    const code = tokenize('$$\nE = mc^2\n$$').find((t) => t.type === 'code')
    expect(code).toMatchObject({ lang: 'math', text: 'E = mc^2' })
  })

  it('leaves money amounts alone', () => {
    expect(protectMath('costs $5 and $10 total')).toBe('costs $5 and $10 total')
    expect(protectMath('a\\$b$')).toBe('a\\$b$')
  })

  it('keeps raw HTML as an html token (rendered as text, never executed)', () => {
    const tokens = tokenize('<script>alert(1)</script>\n\nok')
    expect(tokens[0].type).toBe('html')
  })
})

describe('Markdown component', () => {
  it('renders HTML as visible text, opens links through onLink and copies code', async () => {
    const onLink = jest.fn()
    const onCopy = jest.fn()
    await render(<Markdown text={'<b>raw</b>\n\nGo to [docs](https://example.com/x).\n\n```sh\nls -la\n```\n\n![logo](https://img.example/x.png)'} palette={palette} onLink={onLink} onCopy={onCopy} />)
    expect(screen.getByText('<b>raw</b>')).toBeTruthy()
    await fireEvent.press(screen.getByText('docs'))
    expect(onLink).toHaveBeenCalledWith('https://example.com/x')
    await fireEvent.press(screen.getByLabelText('Copy code'))
    expect(onCopy).toHaveBeenCalledWith('ls -la')
    // Remote images are never fetched: alt text plus a link.
    expect(screen.getByText('[image: logo]')).toBeTruthy()
  })

  it('decodes entities in inline code', async () => {
    await render(<Markdown text={'use `a < b && c`'} palette={palette} onLink={jest.fn()} onCopy={jest.fn()} />)
    expect(screen.getByText('a < b && c')).toBeTruthy()
  })
})
