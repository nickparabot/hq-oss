#!/usr/bin/env node
// Digital Asset Links statement for the HQ App Link host (AC-81 push taps, D11 A-V1 / AC-86 Visa
// sign-in). docs/runbooks/app-links.md says where it goes and how to check it.
//
//   node scripts/assetlinks.js --app com.example.hq.preview=AA:BB:...:FF [--app <pkg>=<sha256>]...
//
// Prints the JSON for https://<linkHost>/.well-known/assetlinks.json. One statement per package,
// relation handle_all_urls only: assetlinks.json has no paths. The paths the app claims are the
// intent filter's (/app/e/ and /app/auth/, scripts/guardrails.mjs AC-81/AC-86); the Auth Tab's
// https redirect check (Chrome) uses the same statement. Fingerprints are of the APP SIGNING
// certificate (Play Console > App integrity, or `eas credentials`), not of the upload key.
const PACKAGES = new Set(['com.example.hq.dev', 'com.example.hq.preview', 'com.example.hq'])
const FINGERPRINT = /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/

function statements(apps) {
  if (!apps.length) throw new Error('at least one --app <package>=<sha256 fingerprint>')
  const byPkg = new Map()
  for (const { pkg, sha256 } of apps) {
    if (/placeholder/.test(pkg)) throw new Error(`${pkg} is a placeholder id (L-3): never publish it`)
    if (!PACKAGES.has(pkg)) throw new Error(`unknown package ${pkg} (expected one of ${[...PACKAGES].join(', ')})`)
    const fp = String(sha256).toUpperCase()
    if (!FINGERPRINT.test(fp)) throw new Error(`${pkg}: fingerprint must be 32 colon-separated hex bytes`)
    const list = byPkg.get(pkg) ?? []
    if (!list.includes(fp)) list.push(fp)
    byPkg.set(pkg, list)
  }
  return [...byPkg].map(([pkg, fps]) => ({
    relation: ['delegate_permission/common.handle_all_urls'],
    target: { namespace: 'android_app', package_name: pkg, sha256_cert_fingerprints: fps }
  }))
}

function parseArgs(argv) {
  const apps = []
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== '--app' || !argv[i + 1]) throw new Error(`unexpected argument ${argv[i]}`)
    const [pkg, sha256] = argv[++i].split('=')
    apps.push({ pkg, sha256 })
  }
  return apps
}

module.exports = { statements, parseArgs, PACKAGES }

if (require.main === module) {
  try {
    process.stdout.write(`${JSON.stringify(statements(parseArgs(process.argv.slice(2))), null, 2)}\n`)
  } catch (e) {
    process.stderr.write(`assetlinks: ${e.message}\n`)
    process.exit(1)
  }
}
