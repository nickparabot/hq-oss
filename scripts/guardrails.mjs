#!/usr/bin/env node
// HQ guard rails (feasibility §12.3 G1–G12, BRIEF rules 2 and 7, PRD AC-7/AC-61/AC-80).
// Everything here runs on Linux with no Android SDK, Mac or Apple account.
//
//   node scripts/guardrails.mjs static             G1, G3, G4, G5, G8, app config + OTA rule
//   node scripts/guardrails.mjs prebuild android   G1/G2 prebuild + G6/SR-17/SR-19/exported checks
//   node scripts/guardrails.mjs prebuild ios       G2 prebuild + bundle id / background / ATS checks
//
// Rails that are review-only or have nothing to check yet are listed in docs/CI.md.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

import sr21 from './guardrails/sr21.js'
import a11y from './guardrails/a11y.js'

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..')
const VARIANTS = ['development', 'preview', 'production']
const EXPECTED_IDS = { development: 'com.example.hq.dev', preview: 'com.example.hq.preview', production: 'com.example.hq' }
const IGNORED_DIRS = new Set(['node_modules', '.git', 'tmp', 'dist', '.expo'])

// AC-78 (A5): what the app manifest may request. Everything else needs a guard-rail change here.
const ALLOWED_ANDROID_PERMISSIONS = new Set([
  'android.permission.INTERNET',
  'android.permission.CAMERA',
  'android.permission.RECORD_AUDIO',
  'android.permission.MODIFY_AUDIO_SETTINGS',
  'android.permission.VIBRATE',
  'android.permission.USE_BIOMETRIC',
  'android.permission.USE_FINGERPRINT',
  'android.permission.POST_NOTIFICATIONS',
  'android.permission.ACCESS_NETWORK_STATE'
])
const IOS_USAGE_REQUIRED = ['NSCameraUsageDescription', 'NSMicrophoneUsageDescription', 'NSPhotoLibraryUsageDescription']
// NSLocalNetworkUsageDescription comes from expo-dev-client's plugin (dev launcher), present since A1.
const IOS_USAGE_ALLOWED = new Set([...IOS_USAGE_REQUIRED, 'NSFaceIDUsageDescription', 'NSLocalNetworkUsageDescription'])
// PRD D-6 / AC-37: the one exported share target.
const SHARE_ACTIVITY = 'expo.modules.hqshare.ShareTargetActivity'
const SHARE_MIME_TYPES = new Set(['text/*', 'image/*', 'application/*'])

let failures = 0
function ok(rail, msg) {
  console.log(`  ok   ${rail}: ${msg}`)
}
function fail(rail, msg) {
  failures += 1
  console.error(`  FAIL ${rail}: ${msg}`)
}
/** Pass/fail in one call: check(rail, passed, okMessage, failMessage). */
function check(rail, passed, okMsg, failMsg) {
  if (passed) ok(rail, okMsg)
  else fail(rail, failMsg)
}
function sh(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts })
}
function walkFiles(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(e.name)) continue
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walkFiles(p, out)
    else out.push(path.relative(ROOT, p))
  }
  return out
}
function walkAbs(dir, out = []) {
  if (!fs.existsSync(dir)) return out
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walkAbs(p, out)
    else out.push(p)
  }
  return out
}
function appConfig(variant) {
  const json = sh('npx', ['expo', 'config', '--type', 'public', '--json'], { env: { ...process.env, APP_VARIANT: variant } })
  return JSON.parse(json)
}

// ---------------------------------------------------------------- static
function staticChecks() {
  // Security B-1 (A1 review): no native module source may be git-ignored.
  {
    const ignored = sh('git', ['ls-files', '--others', '--ignored', '--exclude-standard', '--', 'modules'])
      .split('\n').filter((l) => /^modules\/[^/]+\/(android|ios)\//.test(l))
    check('B-1', ignored.length === 0, 'no module native sources are git-ignored', `module native sources ignored by git: ${ignored.slice(0, 5).join(', ')}`)
  }
  // G1: no committed native dirs.
  const tracked = sh('git', ['ls-files', '--', 'android', 'ios']).trim()
  check('G1', !tracked, 'no android/ or ios/ tracked (CNG)', `android/ or ios/ is tracked:\n${tracked}`)

  // G3: every native module autolinked on Android is also autolinked on iOS.
  const exceptions = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/guardrails/g3-exceptions.json'), 'utf8'))
  const linked = {}
  for (const platform of ['android', 'ios']) {
    const expo = JSON.parse(sh('npx', ['expo-modules-autolinking', 'resolve', '-p', platform, '--json']))
    const rn = JSON.parse(sh('npx', ['expo-modules-autolinking', 'react-native-config', '-p', platform, '--json']))
    linked[platform] = new Set([
      ...expo.modules.map((m) => m.packageName),
      ...Object.entries(rn.dependencies)
        .filter(([, d]) => d.platforms?.[platform])
        .map(([name]) => name)
    ])
  }
  const androidOnly = [...linked.android].filter((n) => !linked.ios.has(n) && !(n in exceptions))
  check('G3', !androidOnly.length, `${linked.android.size} Android native modules, all also link on iOS`, `Android-only native module(s): ${androidOnly.join(', ')} (add an iOS implementation or a written exception in scripts/guardrails/g3-exceptions.json)`)

  // G4: platform files only under src/platform/, and every *.android.* has an *.ios.* sibling.
  const files = walkFiles(ROOT)
  const platformFiles = files.filter((f) => /\.(android|ios|native)\.(t|j)sx?$/.test(f) && !f.startsWith('src/hermes/shared/'))
  const misplaced = platformFiles.filter((f) => !f.startsWith('src/platform/'))
  check('G4', !misplaced.length, 'platform files only under src/platform/', `platform-specific files outside src/platform/: ${misplaced.join(', ')}`)
  const orphans = platformFiles.filter((f) => f.includes('.android.') && !fs.existsSync(path.join(ROOT, f.replace('.android.', '.ios.'))))
  check('G4', !orphans.length, 'every Android adapter has an iOS sibling', `Android adapter(s) with no iOS file next to them: ${orphans.join(', ')}`)
  // (Platform.OS / Platform.select outside src/platform is enforced by ESLint no-restricted-imports.)

  // G5: P-256 / ES256 only in our code.
  const ours = files.filter((f) => /^(app|src|modules)\//.test(f) && !f.startsWith('src/hermes/shared/') && /\.(t|j)sx?$|\.kt$|\.swift$/.test(f) && !/\.test\./.test(f))
  // One narrow exception (D11 A-V1): the Visa client names ES384 because that is Muchiround Visa's
  // ID/tenant token alg, which it CHECKS in a header (src/visa/tokens.ts) and never generates or
  // signs with. Every device key stays P-256. Any other non-P-256 name in those files still fails.
  const VISA_ALG_OK = /^src\/(visa\/[^/]+\.ts|testing\/visa\.ts)$/
  const badAlg = ours.filter((f) => {
    let text = fs.readFileSync(path.join(ROOT, f), 'utf8')
    if (VISA_ALG_OK.test(f)) text = text.replace(/\bES384\b/g, '')
    return /\b(RSA|Ed25519|EdDSA|secp256k1|ES384|ES512|RS256|PS256)\b/.test(text)
  })
  check('G5', !badAlg.length, 'no non-P-256 key algorithms referenced', `non-P-256 key algorithm referenced in: ${badAlg.join(', ')}`)

  // G8: no Android-only attestation dependency (expo-app-integrity covers both platforms).
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })
  const g8 = deps.filter((d) => /play-?integrity|safetynet/i.test(d))
  check('G8', !g8.length, 'no Play Integrity / SafetyNet dependency', `Android-only attestation dependency: ${g8.join(', ')}`)

  // App config per variant: ids (D-3), name (Legal), runtime policy, OTA rule 7.
  //
  // `expo config --type public` strips `updates.codeSigningCertificate` (it is not part of the public
  // manifest), so "is OTA signing configured" is read from the source instead: the value is a path
  // literal, and the quoted form keeps comments from matching.
  const signingConfigured = /codeSigningCertificate\s*:\s*['"`]/.test(fs.readFileSync(path.join(ROOT, 'app.config.ts'), 'utf8'))
  for (const variant of VARIANTS) {
    const before = failures
    const c = appConfig(variant)
    const id = c.android?.package
    if (c.ios?.bundleIdentifier !== id) fail('ids', `${variant}: ios.bundleIdentifier ${c.ios?.bundleIdentifier} != android.package ${id}`)
    if (EXPECTED_IDS[variant] && id !== EXPECTED_IDS[variant]) fail('ids', `${variant}: id ${id}, expected ${EXPECTED_IDS[variant]}`)
    if (variant === 'production' && /placeholder/.test(id)) fail('ids', `production id ${id} still carries the placeholder (L-3 settled 2026-11-11: com.example.hq)`)
    if (/hermes/i.test(c.name) || /hermes/i.test(c.slug)) fail('name', `${variant}: app name/slug contains "Hermes" (Legal)`)
    // SR-23 runtime version. OTA is off, so the value is inert and must be static: a fingerprint is
    // built from inputs only the builder has (the GOOGLE_SERVICES_JSON file secret behind
    // extra.push.fcm, EAS's external config file, and a post-`expo prebuild` native tree), so a local
    // one can never match EAS's and every CLI `eas build` dies in CONFIGURE_EXPO_UPDATES
    // (t_0d13c6b2). Signed OTA needs the fingerprint back, with upstream #3954's sourceSkips.
    const runtime = c.runtimeVersion
    const runtimePolicy = typeof runtime === 'string' ? 'static' : runtime?.policy
    const signed = signingConfigured
    if (!signed && runtimePolicy !== 'static') fail('runtime', `${variant}: runtimeVersion ${JSON.stringify(runtime)} — OTA is off (BRIEF rule 7), so it must be a static string; a fingerprint policy can never match EAS's and fails every CLI build`)
    if (signed && runtimePolicy !== 'fingerprint') fail('runtime', `${variant}: signed OTA needs runtimeVersion { policy: 'fingerprint' }, got ${JSON.stringify(runtime)}`)
    if (c.updates?.enabled !== false && !signed) fail('OTA', `${variant}: updates enabled without codeSigningCertificate (BRIEF rule 7)`)
    if (c.updates?.url && !signed) fail('OTA', `${variant}: update URL set without code signing (BRIEF rule 7)`)
    // SR-20 / Security N-4: only the dev client registers a URL scheme.
    if (variant !== 'development' && c.scheme) fail('SR-20', `${variant}: custom URL scheme ${JSON.stringify(c.scheme)} registered (launcher only outside dev)`)
    if (failures === before) ok('config', `${variant}: ${c.name} / ${id}, runtime ${runtimePolicy}, OTA ${signed ? 'signed' : 'off'}`)
  }

  // SR-20 / Security N-4: every external URL is sent to "/" (app/+native-intent.tsx). The
  // behaviour is unit-tested in src/pairing/a2-hardening.test.ts; this checks it is wired.
  {
    const intent = path.join(ROOT, 'app/+native-intent.tsx')
    const text = fs.existsSync(intent) ? fs.readFileSync(intent, 'utf8') : ''
    check('SR-20', /export function redirectSystemPath\b/.test(text), 'app/+native-intent.tsx redirects every system URL', 'app/+native-intent.tsx with redirectSystemPath is missing (external URLs would route into the app)')
  }
  // SR-21 / Security N-3, amended by R-SCR-1: FLAG_SECURE is app-wide from the first frame
  // (plugins/with-secure-window.js). Only the screen-security adapter may clear it, from one native
  // and one JS call site (scripts/guardrails/sr21.js, tested in sr21.test.js).
  {
    const bad = sr21.sr21Violations(ours.map((f) => ({ path: f, text: fs.readFileSync(path.join(ROOT, f), 'utf8') })))
    check('SR-21', !bad.length, 'only the screen-security adapter clears FLAG_SECURE (R-SCR-1)', bad.join('; '))
    const cfg = fs.readFileSync(path.join(ROOT, 'app.config.ts'), 'utf8')
    check('SR-21', /['"]\.\/plugins\/with-secure-window\.js['"]/.test(cfg), 'with-secure-window plugin is in app.config.ts', 'plugins/with-secure-window.js is not in app.config.ts plugins')
  }

  // AC-34 / SR-1: the app never calls the backend's voice-config route (it hands out provider keys).
  // Comments may name it; a string literal in app code may not.
  {
    const hits = ours.filter((f) => /^(app|src)\//.test(f) && /['"`][^'"`\n]*voice-config/.test(fs.readFileSync(path.join(ROOT, f), 'utf8')))
    check('AC-34', !hits.length, 'no voice-config route in app code', `voice-config referenced in: ${hits.join(', ')}`)
  }
  // AC-60 (A8): every Pressable is a labelled control; no literal tap target under 48 dp.
  {
    const tsx = ours.filter((f) => /^(app|src)\//.test(f) && f.endsWith('.tsx'))
    const { bad, count } = a11y.a11yViolations(tsx.map((f) => ({ path: f, text: fs.readFileSync(path.join(ROOT, f), 'utf8') })))
    check('AC-60', !bad.length, `${count} Pressables, all with a role and a label, none under 48 dp`, bad.join('; '))
  }
  // A8 / Play internal testing prep (deferred by Kuda 2026-10-30): the production profile builds an
  // AAB, submit goes to the internal track as a draft only, no Play credentials are committed, and
  // nothing in the repo runs a production build or a submit (Nick runs those by hand after Kuda's go).
  {
    const eas = JSON.parse(fs.readFileSync(path.join(ROOT, 'eas.json'), 'utf8'))
    const prod = eas.build?.production ?? {}
    const sub = eas.submit?.production?.android ?? {}
    const probs = []
    if (prod.android?.buildType !== 'app-bundle') probs.push('build.production.android.buildType is not app-bundle')
    if (prod.env?.APP_VARIANT !== 'production') probs.push('build.production.env.APP_VARIANT is not production')
    if (sub.track !== 'internal') probs.push(`submit.production.android.track is ${JSON.stringify(sub.track)}, expected "internal"`)
    if (sub.releaseStatus !== 'draft') probs.push(`submit.production.android.releaseStatus is ${JSON.stringify(sub.releaseStatus)}, expected "draft"`)
    if (sub.serviceAccountKeyPath) probs.push('submit.production.android.serviceAccountKeyPath is set (Play key stays out of the repo; use EAS-stored credentials)')
    const runners = files.filter((f) => /^(package\.json|bin\/|scripts\/(?!guardrails\.mjs)|\.github\/)/.test(f) && /\beas\s+(submit|build\b[^\n]*--profile[= ]production)/.test(fs.readFileSync(path.join(ROOT, f), 'utf8')))
    if (runners.length) probs.push(`production build/submit is scripted in: ${runners.join(', ')}`)
    check('Play', !probs.length, 'production profile = AAB, submit = internal track draft, no Play key, no scripted build/submit', probs.join('; '))
  }
  // OTA rule 7, publishing side: no `eas update` anywhere in scripts or workflows until signing exists.
  const publishers = files.filter((f) => /^(package\.json|bin\/|scripts\/(?!guardrails\.mjs)|\.github\/)/.test(f) && /\beas\s+update\b/.test(fs.readFileSync(path.join(ROOT, f), 'utf8')))
  check('OTA', !publishers.length, 'no eas update publishing step', `eas update is invoked in: ${publishers.join(', ')} (OTA publishing stays off until signing, BRIEF rule 7)`)
}

// ---------------------------------------------------------------- prebuild
function stageProject(dest) {
  fs.rmSync(dest, { recursive: true, force: true })
  fs.mkdirSync(dest, { recursive: true })
  const list = sh('git', ['ls-files', '-co', '--exclude-standard']).split('\n').filter((f) => f && !f.startsWith('tmp/'))
  for (const f of list) {
    const src = path.join(ROOT, f)
    if (!fs.existsSync(src)) continue // deleted in the working tree
    fs.mkdirSync(path.dirname(path.join(dest, f)), { recursive: true })
    fs.cpSync(src, path.join(dest, f))
  }
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dest, 'node_modules'))
}

function prebuild(platform) {
  for (const variant of VARIANTS) {
    const dest = path.join(ROOT, 'tmp/prebuild', `${platform}-${variant}`)
    stageProject(dest)
    sh('npx', ['expo', 'prebuild', '--platform', platform, '--no-install'], {
      cwd: dest,
      env: { ...process.env, CI: '1', EXPO_NO_GIT_STATUS: '1', APP_VARIANT: variant },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    ok('G2', `${platform} prebuild (${variant}) generated`)
    if (platform === 'android') androidChecks(dest, variant)
    else iosChecks(dest, variant)
  }
}

function androidChecks(dest, variant) {
  const manifest = fs.readFileSync(path.join(dest, 'android/app/src/main/AndroidManifest.xml'), 'utf8')
  const tag = `android/${variant}`
  // G6 / AC-80: FOREGROUND_SERVICE never requested; the remove marker strips it from library manifests too.
  const fgs = [...manifest.matchAll(/<uses-permission[^>]*android\.permission\.FOREGROUND_SERVICE[^>]*>/g)].map((m) => m[0])
  if (fgs.length === 0 || fgs.some((l) => !/tools:node="remove"/.test(l))) fail('G6', `${tag}: FOREGROUND_SERVICE not blocked with tools:node="remove"`)
  else ok('G6', `${tag}: FOREGROUND_SERVICE blocked`)
  if (/<service\b/.test(manifest)) fail('G6', `${tag}: app manifest declares a <service>`)
  // AC-78 (A5): requested permissions are an allowlist. RECORD_AUDIO is now allowed for dictation
  // (asked at point of use); the scanner itself still never records (expo-camera
  // recordAudioAndroid: false). Anything else, e.g. location, contacts, SMS, fails here.
  const requested = [...manifest.matchAll(/<uses-permission(?:-sdk-23)?\b[^>]*>/g)]
    .map((m) => m[0])
    .filter((l) => !/tools:node="remove"/.test(l))
    .map((l) => l.match(/android:name="([^"]+)"/)?.[1] ?? '?')
  const extraPerms = requested.filter((p) => !ALLOWED_ANDROID_PERMISSIONS.has(p))
  check('AC-78', !extraPerms.length, `${tag}: permissions within the allowlist (${requested.map((p) => p.replace('android.permission.', '')).join(', ')})`, `${tag}: permission(s) outside the AC-78 allowlist: ${extraPerms.join(', ')}`)
  // SR-19: no backup.
  check('SR-19', /android:allowBackup="false"/.test(manifest), `${tag}: allowBackup=false`, `${tag}: allowBackup is not false`)
  // SR-17 / AC-7: release manifest never allows cleartext (debug overlays may, for Metro on loopback).
  check('SR-17', !(/usesCleartextTraffic="true"/.test(manifest)), `${tag}: no cleartext in main manifest`, `${tag}: main manifest allows cleartext`)
  // Security: hq-pair: is handled only by the in-app scanner, never as an intent filter.
  if (/android:scheme="hq-pair"/.test(manifest)) fail('pairing', `${tag}: hq-pair scheme is exported as an intent filter`)
  if (variant !== 'development' && /android:scheme="exp\+/.test(manifest)) fail('exported', `${tag}: dev-launcher scheme exported in a non-dev build`)
  // SR-20 / Security N-4: outside dev, no VIEW/BROWSABLE filter at all (launcher only). Dev: only
  // the dev-client schemes.
  // Only intent filters count (a <queries> entry for https is package visibility, not an entry point).
  // A6 / AC-81: with HQ_APP_LINK_HOST set, exactly one extra filter is allowed: the verified push-tap
  // App Link (autoVerify, https, that host, /app/e/ prefix). It is checked here and left out of
  // the checks below.
  const allFilters = [...manifest.matchAll(/<intent-filter\b[\s\S]*?<\/intent-filter>/g)].map((m) => m[0])
  const linkHost = process.env.HQ_APP_LINK_HOST || ''
  const isAppLink = (f) => /android:scheme="https"/.test(f)
  const appLinks = allFilters.filter(isAppLink)
  if (linkHost) {
    const f = appLinks[0] ?? ''
    const datas = [...f.matchAll(/<data\b[^>]*>/g)].map((m) => m[0])
    const good =
      appLinks.length === 1 &&
      /android:autoVerify="true"/.test(f) &&
      datas.length >= 1 &&
      datas.every((d) => /android:scheme="https"/.test(d) && d.includes(`android:host="${linkHost}"`) && /android:pathPrefix="\/app\/(e|auth)\/"/.test(d) && !/android:(path|pathPattern|pathAdvancedPattern|pathSuffix|port)=/.test(d)) &&
      [...f.matchAll(/<action android:name="([^"]+)"/g)].map((m) => m[1]).join() === 'android.intent.action.VIEW'
    // D11 A-V1 (AC-86): the same filter carries exactly the two prefixes /app/e/ (push tap) and
    // /app/auth/ (Visa sign-in redirect, Custom Tab fallback; plugins/with-visa-auth-tab.js).
    const prefixes = datas.map((d) => d.match(/android:pathPrefix="([^"]+)"/)?.[1]).sort().join(' ')
    check('AC-81', good, `${tag}: one verified App Link https://${linkHost}/app/e/`, `${tag}: App Link filter is not exactly autoVerify https://${linkHost}/app/e/ (${appLinks.length} https filter(s))`)
    check('AC-86', prefixes === '/app/auth/ /app/e/', `${tag}: App Link paths ${prefixes}`, `${tag}: App Link paths are "${prefixes}", expected exactly /app/auth/ and /app/e/`)
  } else {
    check('AC-81', !appLinks.length, `${tag}: no App Link (HQ_APP_LINK_HOST unset)`, `${tag}: https intent filter present without HQ_APP_LINK_HOST`)
  }
  const filters = allFilters.filter((f) => !(linkHost && isAppLink(f))).join('\n')
  const schemes = [...filters.matchAll(/android:scheme="([^"]+)"/g)].map((m) => m[1])
  if (variant === 'development') {
    const extra = schemes.filter((s) => s !== 'hq-dev' && s !== 'exp+hq')
    check('SR-20', !extra.length, `${tag}: only dev-client schemes (${schemes.join(', ') || 'none'})`, `${tag}: unexpected scheme(s) ${extra.join(', ')}`)
  } else {
    check('SR-20', !/android\.intent\.category\.BROWSABLE/.test(filters) && !schemes.length, `${tag}: no BROWSABLE intent filter, no scheme (launcher only)`, `${tag}: BROWSABLE filter or scheme exported (${schemes.join(', ')})`)
  }
  // SR-21 / Security N-3: FLAG_SECURE set in MainActivity.onCreate before super.onCreate.
  const mainActivity = walkAbs(path.join(dest, 'android/app/src/main/java')).find((p) => p.endsWith('/MainActivity.kt'))
  const ma = mainActivity ? fs.readFileSync(mainActivity, 'utf8') : ''
  const flagAt = ma.indexOf('window.setFlags(WindowManager.LayoutParams.FLAG_SECURE, WindowManager.LayoutParams.FLAG_SECURE)')
  const superAt = ma.search(/super\.onCreate\(/)
  check('SR-21', flagAt >= 0 && superAt > flagAt && /import android\.view\.WindowManager/.test(ma) && /setHideOverlayWindows\(true\)/.test(ma), `${tag}: FLAG_SECURE + hidden overlays in MainActivity before super.onCreate`, `${tag}: MainActivity does not set FLAG_SECURE before super.onCreate`)
  // Every component sets android:exported explicitly.
  const components = [...manifest.matchAll(/<(activity|service|receiver|provider)\b[^>]*>/g)].map((m) => m[0])
  const implicit = components.filter((c) => !/android:exported=/.test(c))
  check('exported', !implicit.length, `${tag}: ${components.length} component(s), exported explicit`, `${tag}: component(s) without explicit android:exported`)
  shareTargetChecks(manifest, tag)
  shareProviderChecks(manifest, tag)
  const gradle = fs.readFileSync(path.join(dest, 'android/app/build.gradle'), 'utf8')
  const appId = gradle.match(/applicationId ['"]([^'"]+)['"]/)?.[1]
  check('ids', appId && appId === EXPECTED_IDS[variant], `${tag}: applicationId ${appId}`, `${tag}: applicationId ${appId}`)
}

/**
 * PRD D-6 / AC-37: exported activities are exactly the launcher (.MainActivity) and the share
 * target. The share target has exactly one intent filter: ACTION_SEND + DEFAULT, MIME types from
 * the plugin list, no scheme/host/path, no BROWSABLE, no other action. No exported service,
 * receiver or provider in the app manifest.
 */
function shareTargetChecks(manifest, tag) {
  const blocks = [...manifest.matchAll(/<(activity|activity-alias|service|receiver|provider)\b([^>]*?)(\/>|>([\s\S]*?)<\/\1>)/g)].map((m) => ({ kind: m[1], attrs: m[2], body: m[4] ?? '' }))
  const nameOf = (b) => b.attrs.match(/android:name="([^"]+)"/)?.[1] ?? '?'
  const exported = blocks.filter((b) => /android:exported="true"/.test(b.attrs))
  const names = exported.map((b) => `${b.kind}:${nameOf(b)}`).sort()
  const want = [`activity:${SHARE_ACTIVITY}`, 'activity:.MainActivity'].sort()
  check('D-6', JSON.stringify(names) === JSON.stringify(want), `${tag}: exported = launcher + share target only`, `${tag}: exported components ${names.join(', ')} (expected exactly ${want.join(', ')})`)

  const share = blocks.find((b) => b.kind === 'activity' && nameOf(b) === SHARE_ACTIVITY)
  if (!share) return fail('D-6', `${tag}: share target activity missing`)
  const filters = [...share.body.matchAll(/<intent-filter\b[\s\S]*?<\/intent-filter>/g)].map((m) => m[0])
  const f = filters[0] ?? ''
  const actions = [...f.matchAll(/<action android:name="([^"]+)"/g)].map((m) => m[1])
  const categories = [...f.matchAll(/<category android:name="([^"]+)"/g)].map((m) => m[1])
  const datas = [...f.matchAll(/<data\b[^>]*>/g)].map((m) => m[0])
  const mimes = datas.map((d) => d.match(/android:mimeType="([^"]+)"/)?.[1])
  const problems = []
  if (filters.length !== 1) problems.push(`${filters.length} intent filters`)
  if (actions.length !== 1 || actions[0] !== 'android.intent.action.SEND') problems.push(`actions ${actions.join(', ')}`)
  if (categories.length !== 1 || categories[0] !== 'android.intent.category.DEFAULT') problems.push(`categories ${categories.join(', ')}`)
  if (datas.some((d) => /android:(scheme|host|port|path|pathPrefix|pathPattern|pathAdvancedPattern|pathSuffix|ssp\w*)=/.test(d))) problems.push('data scheme/host/path')
  if (!mimes.length || mimes.some((m) => !m || !SHARE_MIME_TYPES.has(m))) problems.push(`mime types ${mimes.join(', ')}`)
  if (!/android:noHistory="true"/.test(share.attrs) || !/android:excludeFromRecents="true"/.test(share.attrs)) problems.push('not noHistory/excludeFromRecents')
  if (/android:launchMode=/.test(share.attrs)) problems.push('custom launchMode (it must stay a fresh, short-lived task)')
  check('D-6', !problems.length, `${tag}: share target = one ACTION_SEND filter (${mimes.join(', ')}), no scheme`, `${tag}: share target filter: ${problems.join('; ')}`)
  // No SEND_MULTIPLE / PROCESS_TEXT anywhere in the manifest.
  check('D-6', !/android\.intent\.action\.(SEND_MULTIPLE|PROCESS_TEXT|SENDTO)/.test(manifest), `${tag}: no SEND_MULTIPLE / SENDTO / PROCESS_TEXT`, `${tag}: SEND_MULTIPLE, SENDTO or PROCESS_TEXT declared`)
}

/**
 * SR-MC-7 / Anton D3 N-4: Share uses HQ's own FileProvider, not exported, with per-URI grants, and
 * its paths are ONLY cacheDirectory/hq-share/. The Kotlin share call uses that authority.
 */
function shareProviderChecks(manifest, tag) {
  const NAME = 'expo.modules.hqmedia.HqShareFileProvider'
  const block = [...manifest.matchAll(/<provider\b([^>]*?)(\/>|>([\s\S]*?)<\/provider>)/g)].find((m) => m[1].includes(`android:name="${NAME}"`))
  const attrs = block?.[1] ?? ''
  const body = block?.[3] ?? ''
  const problems = []
  if (!block) problems.push('provider missing')
  if (!/android:exported="false"/.test(attrs)) problems.push('not exported="false"')
  if (!/android:grantUriPermissions="true"/.test(attrs)) problems.push('no grantUriPermissions')
  if (!/android:authorities="[^"]+\.hqshare"/.test(attrs)) problems.push('authority is not <applicationId>.hqshare')
  if (!/android:name="android\.support\.FILE_PROVIDER_PATHS"\s+android:resource="@xml\/hq_share_paths"/.test(body)) problems.push('paths resource is not @xml/hq_share_paths')
  const xml = fs.readFileSync(path.join(ROOT, 'modules/hq-media/android/src/main/res/xml/hq_share_paths.xml'), 'utf8').replace(/<!--[\s\S]*?-->/g, '')
  const entries = [...xml.matchAll(/<([a-z-]+-path)\b([^>]*)\/>/g)].map((m) => `${m[1]} ${m[2].match(/path="([^"]*)"/)?.[1] ?? '?'}`)
  if (JSON.stringify(entries) !== JSON.stringify(['cache-path hq-share/'])) problems.push(`paths ${entries.join(', ') || 'none'} (expected only cache-path hq-share/)`)
  const kt = fs.readFileSync(path.join(ROOT, 'modules/hq-media/android/src/main/java/expo/modules/hqmedia/HqMediaModule.kt'), 'utf8')
  if (!kt.includes('"${context.packageName}.hqshare"') || /FileSystemFileProvider/.test(kt.replace(/\/\*[\s\S]*?\*\//g, ''))) problems.push('share() does not use the .hqshare authority')
  check('SR-MC-7', !problems.length, `${tag}: Share FileProvider = HqShareFileProvider, not exported, hq-share/ only`, `${tag}: Share FileProvider: ${problems.join('; ')}`)
}

function iosChecks(dest, variant) {
  const tag = `ios/${variant}`
  const iosDir = path.join(dest, 'ios')
  const projectDir = fs.readdirSync(iosDir).find((d) => d.endsWith('.xcodeproj'))
  if (!projectDir) return fail('G2', `${tag}: no .xcodeproj generated`)
  const pbx = fs.readFileSync(path.join(iosDir, projectDir, 'project.pbxproj'), 'utf8')
  const bundleId = pbx.match(/PRODUCT_BUNDLE_IDENTIFIER = "?([^";]+)"?;/)?.[1]
  check('ids', bundleId && bundleId === EXPECTED_IDS[variant], `${tag}: bundle id ${bundleId}`, `${tag}: bundle id ${bundleId}`)
  const plist = fs.readFileSync(path.join(iosDir, projectDir.replace('.xcodeproj', ''), 'Info.plist'), 'utf8')
  // G6: no background modes in the core flow.
  check('G6', !(/<key>UIBackgroundModes<\/key>/.test(plist)), `${tag}: no UIBackgroundModes`, `${tag}: UIBackgroundModes declared`)
  // SR-17 (iOS later): ATS must not allow arbitrary loads.
  check('SR-17', !(/<key>NSAllowsArbitraryLoads<\/key>\s*<true\/>/.test(plist)), `${tag}: ATS arbitrary loads off`, `${tag}: NSAllowsArbitraryLoads is true`)
  if (/<string>hq-pair<\/string>/.test(plist)) fail('pairing', `${tag}: hq-pair registered as a URL scheme`)
  // SR-20 / Security N-4: no HQ custom scheme outside dev (the bundle-id scheme Expo adds stays
  // until I2; app/+native-intent.tsx sends any URL to "/").
  if (variant !== 'development') {
    check('SR-20', !/<string>hq(-preview|-dev)?<\/string>/.test(plist), `${tag}: no hq custom URL scheme`, `${tag}: hq custom URL scheme registered`)
  }
  // AC-78 (A5): purpose strings for camera, mic and photos; nothing else that implies a sensor
  // or personal-data permission.
  const usage = [...plist.matchAll(/<key>(NS[A-Za-z]+UsageDescription)<\/key>/g)].map((m) => m[1])
  const missing = IOS_USAGE_REQUIRED.filter((k) => !usage.includes(k))
  const extraUsage = usage.filter((k) => !IOS_USAGE_ALLOWED.has(k))
  check('AC-78', !missing.length && !extraUsage.length, `${tag}: usage descriptions ${usage.join(', ')}`, `${tag}: usage descriptions missing [${missing.join(', ')}] or not allowed [${extraUsage.join(', ')}]`)
}

// ---------------------------------------------------------------- main
const [cmd, platform] = process.argv.slice(2)
if (cmd === 'static') staticChecks()
else if (cmd === 'prebuild' && (platform === 'android' || platform === 'ios')) prebuild(platform)
else {
  console.error('usage: scripts/guardrails.mjs static | prebuild android|ios')
  process.exit(2)
}
if (failures > 0) {
  console.error(`guardrails: ${failures} failure(s)`)
  process.exit(1)
}
console.log('guardrails: all checks passed')
