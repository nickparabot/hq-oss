/**
 * Guard rail AC-60 (A8 accessibility pass): every Pressable in app code is a labelled control.
 *
 *   - accessibilityRole and accessibilityLabel on every <Pressable> (TalkBack reads the label;
 *     the role says what a tap does). A tag that spreads props ({...rest}) passes the label on.
 *   - A literal minHeight below 48 on a Pressable fails (48 dp tap targets). Sizes that come from
 *     a StyleSheet are checked by review and the QA screenshots, not here.
 *
 * Input: [{ path, text }] for app/ and src/ .tsx sources (tests excluded). Output: messages.
 */
const MIN_DP = 48

/** Opening tags `<Name ...>` with their 1-based line, braces balanced (JSX expressions). */
function openingTags(text, name) {
  const out = []
  const open = `<${name}`
  let i = 0
  while ((i = text.indexOf(open, i)) !== -1) {
    const next = text[i + open.length]
    if (!/[\s>/]/.test(next || '')) {
      i += 1
      continue
    }
    let depth = 0
    let j = i + open.length
    for (; j < text.length; j += 1) {
      const c = text[j]
      if (c === '{') depth += 1
      else if (c === '}') depth -= 1
      else if (c === '>' && depth === 0 && text[j - 1] !== '=') break
    }
    out.push({ line: text.slice(0, i).split('\n').length, tag: text.slice(i, j + 1) })
    i = j
  }
  return out
}

function a11yViolations(files) {
  const bad = []
  let count = 0
  for (const { path, text } of files) {
    for (const { line, tag } of openingTags(text, 'Pressable')) {
      count += 1
      const where = `${path}:${line}`
      if (!/\baccessibilityRole=/.test(tag)) bad.push(`${where} Pressable without accessibilityRole`)
      if (!/\baccessibilityLabel=/.test(tag) && !/\{\s*\.\.\./.test(tag)) bad.push(`${where} Pressable without accessibilityLabel`)
      for (const m of tag.matchAll(/minHeight:\s*(\d+)/g)) if (Number(m[1]) < MIN_DP) bad.push(`${where} Pressable minHeight ${m[1]} < ${MIN_DP}`)
    }
  }
  return { bad, count }
}

module.exports = { a11yViolations, openingTags, MIN_DP }
