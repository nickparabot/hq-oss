// eslint-disable-next-line @typescript-eslint/no-require-imports
const { a11yViolations, openingTags } = require('./a11y.js')

describe('AC-60 guard rail', () => {
  it('passes labelled Pressables and flags missing roles, labels and small literal targets', () => {
    const ok = `<Pressable onPress={() => go({ a: 1 })} accessibilityRole="button" accessibilityLabel="Go" style={{ minHeight: 48 }}>`
    const bad = `<Pressable onPress={go} style={{ minHeight: 40 }}>\n<PressableThing />`
    const spread = `<Pressable {...props} accessibilityRole="button">`
    const r = a11yViolations([
      { path: 'a.tsx', text: ok },
      { path: 'b.tsx', text: bad },
      { path: 'c.tsx', text: spread }
    ])
    expect(r.count).toBe(3)
    expect(r.bad).toEqual(['b.tsx:1 Pressable without accessibilityRole', 'b.tsx:1 Pressable without accessibilityLabel', 'b.tsx:1 Pressable minHeight 40 < 48'])
    expect(openingTags('<Pressable onPress={() => a > b}>x', 'Pressable')[0].tag).toBe('<Pressable onPress={() => a > b}>')
  })
})
