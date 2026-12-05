// SR-21 (Security A2 review N-3): FLAG_SECURE for the whole app, set in MainActivity.onCreate
// BEFORE super.onCreate, so no frame is capturable (screenshots, screen recording, casting, the
// recents thumbnail) until the app itself decides otherwise.
//
// BRIEF R-SCR-1: the user may turn on Settings > "Allow screenshots" (Class 3 biometric). Only
// then, after start-up has read that setting, does src/platform/screen-security.ts clear the flag
// for ordinary screens. Pairing, Devices and every decision sheet stay secure (AC-82).
//
// Also hides other apps' overlay windows (API 31+, HIDE_OVERLAY_WINDOWS from modules/hq-device-key)
// and, below API 31, drops touches that arrive while another window obscures ours (tapjacking).
//
// Fails the prebuild if the MainActivity template has no `super.onCreate(` anchor: a silent skip
// would ship a build without the flag. scripts/guardrails.mjs (prebuild android) checks the result.
const { withMainActivity } = require('expo/config-plugins')

const MARKER = '// hq: SR-21 secure window'
const IMPORT = 'import android.view.WindowManager'

function addSecureWindow(src) {
  if (src.includes(MARKER)) return src
  const anchor = /^([ \t]*)super\.onCreate\(([^)]*)\)[ \t]*$/m
  const m = src.match(anchor)
  if (!m) throw new Error('with-secure-window: no super.onCreate(...) in MainActivity.kt; cannot set FLAG_SECURE (SR-21)')
  const indent = m[1]
  const before = [
    `${indent}${MARKER}: FLAG_SECURE before the first frame, for every screen.`,
    `${indent}window.setFlags(WindowManager.LayoutParams.FLAG_SECURE, WindowManager.LayoutParams.FLAG_SECURE)`,
    `${indent}if (Build.VERSION.SDK_INT >= 31) window.setHideOverlayWindows(true)`
  ].join('\n')
  const after = [
    `${indent}// hq: below API 31 there is no overlay hiding; refuse obscured touches instead.`,
    `${indent}if (Build.VERSION.SDK_INT < 31) window.decorView.filterTouchesWhenObscured = true`
  ].join('\n')
  let out = src.replace(anchor, `${before}\n${m[0]}\n${after}`)
  if (!out.includes(IMPORT)) out = out.replace(/^(package [^\n]+\n)/, `$1\n${IMPORT}\n`)
  if (!/^import android\.os\.Build$/m.test(out)) out = out.replace(IMPORT, `import android.os.Build\n${IMPORT}`)
  return out
}

function withSecureWindow(config) {
  return withMainActivity(config, (cfg) => {
    if (cfg.modResults.language !== 'kt') throw new Error('with-secure-window: MainActivity is not Kotlin')
    cfg.modResults.contents = addSecureWindow(cfg.modResults.contents)
    return cfg
  })
}

module.exports = withSecureWindow
module.exports.addSecureWindow = addSecureWindow
module.exports.MARKER = MARKER
