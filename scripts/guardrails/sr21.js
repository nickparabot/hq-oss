/**
 * Guard rail SR-21 (Security A2 N-3), as amended by R-SCR-1 (Kuda 2026-10-30).
 *
 * FLAG_SECURE is set app-wide in MainActivity.onCreate (plugins/with-secure-window.js). Only the
 * screen-security adapter may clear it:
 *   - native: exactly one clear, in HqDeviceKeyModule.kt (setScreenSecure);
 *   - JS: setScreenSecure is called only from src/platform/screen-security.ts, from one call site.
 *     That adapter clears only when the user's setting is ON and no sensitive surface is open
 *     (Jest: src/platform/screen-security.test.ts).
 * Nothing may stop hiding overlays, and the old per-screen toggle name stays banned.
 *
 * Input: [{ path, text }] for app/, src/ and modules/ sources (tests excluded). Output: messages.
 */
const NATIVE_CLEAR_FILE = 'modules/hq-device-key/android/src/main/java/expo/modules/hqdevicekey/HqDeviceKeyModule.kt'
const ADAPTER = 'src/platform/screen-security.ts'

// Ways to clear the flag: clearFlags(FLAG_SECURE), setFlags(0, FLAG_SECURE), masking it out.
const CLEAR = /clearFlags\([^)]*FLAG_SECURE|setFlags\(\s*0\s*,[^)]*FLAG_SECURE|FLAG_SECURE\s*\.inv\(\)|~\s*(?:WindowManager\.LayoutParams\.)?FLAG_SECURE/g
const BANNED = /setSecureWindow|setHideOverlayWindows\(\s*false\s*\)/

function count(text, re) {
  return (text.match(re) || []).length
}

function sr21Violations(files) {
  const out = []
  let nativeClears = 0
  let adapterCalls = 0
  for (const { path, text } of files) {
    const clears = count(text, CLEAR)
    if (path === NATIVE_CLEAR_FILE) nativeClears = clears
    else if (clears) out.push(`${path}: clears FLAG_SECURE (only ${NATIVE_CLEAR_FILE} may)`)
    if (BANNED.test(text)) out.push(`${path}: setSecureWindow or setHideOverlayWindows(false)`)
    const calls = count(text, /\bsetScreenSecure\b/g)
    if (/\.(t|j)sx?$/.test(path) && calls) {
      if (path === ADAPTER) adapterCalls = count(text, /\.setScreenSecure\(/g)
      else out.push(`${path}: calls setScreenSecure (only ${ADAPTER} may)`)
    }
  }
  if (nativeClears > 1) out.push(`${NATIVE_CLEAR_FILE}: ${nativeClears} FLAG_SECURE clears (exactly one, in setScreenSecure)`)
  if (adapterCalls > 1) out.push(`${ADAPTER}: ${adapterCalls} setScreenSecure call sites (exactly one)`)
  return out
}

module.exports = { sr21Violations, NATIVE_CLEAR_FILE, ADAPTER }
