#!/usr/bin/env node
// Open-source licences: notices for the in-app screen + THIRD_PARTY_NOTICES, and the
// lockfile licence scan (PRD AC-61, Legal L-4).
//
//   node scripts/licences.mjs --write [--export-dir tmp/export]   regenerate
//   node scripts/licences.mjs --check [--export-dir tmp/export]   CI: scan + drift check
//
// What is "bundled": every npm package with JS in the exported iOS/Android bundles
// (read from the source maps of `expo export --source-maps`), plus every package
// with native code autolinked on Android or iOS, plus @hermes/shared (Nous MIT).
// Native libraries pulled by Gradle/CocoaPods (not npm) are out of scope here;
// see docs/LICENCES.md.
//
// Scan: the production dependency tree from the lockfile (`npm query .prod`).
// GPL / AGPL / LGPL with no permissive alternative, or no licence at all, fails.
// Anything outside Legal's cleared list (MIT, BSD, Apache-2.0, ISC) is reported.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..')
const NOTICES_JSON = path.join(ROOT, 'src/licences/notices.json')
const NOTICES_TXT = path.join(ROOT, 'THIRD_PARTY_NOTICES')
const HERMES = '@hermes/shared'

const args = process.argv.slice(2)
const mode = args.includes('--write') ? 'write' : args.includes('--check') ? 'check' : null
const exportIdx = args.indexOf('--export-dir')
const exportDir = path.resolve(ROOT, exportIdx >= 0 && args[exportIdx + 1] ? args[exportIdx + 1] : 'tmp/export')
if (!mode) {
  console.error('usage: scripts/licences.mjs --write|--check [--export-dir DIR]')
  process.exit(2)
}

const CLEARED = new Set(['MIT', 'ISC', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', '0BSD'])
const COPYLEFT = /\b(A|L)?GPL\b|GPL-|AGPL|LGPL/i

// ---------- helpers ----------
function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function licenseString(pkg) {
  const l = pkg.license ?? pkg.licenses
  if (!l) return null
  if (typeof l === 'string') return l
  if (Array.isArray(l)) return l.map((x) => (typeof x === 'string' ? x : x.type)).join(' OR ')
  return l.type ?? null
}

/** Allowed if some OR-alternative is free of copyleft. */
export function classify(license) {
  if (!license || /^(UNLICENSED|UNKNOWN|SEE LICENSE IN)/i.test(license)) return 'unlicensed'
  const alternatives = license.replace(/[()]/g, '').split(/\s+OR\s+/i)
  const permissive = alternatives.filter((alt) => !COPYLEFT.test(alt))
  if (permissive.length === 0) return 'copyleft'
  const cleared = permissive.some((alt) => alt.split(/\s+AND\s+/i).every((id) => CLEARED.has(id.trim())))
  return cleared ? 'cleared' : 'review'
}

function licenceText(dir, pkg) {
  const files = fs.readdirSync(dir).filter((f) => /^(licen[cs]e|copying|notice)([.-].*)?$/i.test(f)).sort()
  if (files.length > 0) {
    return files.map((f) => fs.readFileSync(path.join(dir, f), 'utf8').replace(/\r\n/g, '\n').trim()).join('\n\n')
  }
  const repo = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url
  return `Licensed under ${licenseString(pkg) ?? 'an unspecified licence'}. The package ships no licence file${repo ? `; see ${repo}` : ''}.`
}

/** "node_modules/a/node_modules/@b/c/lib/x.js" -> "node_modules/a/node_modules/@b/c" */
function packageDirFromSource(source) {
  const rel = source.replace(/^\/+/, '')
  const i = rel.lastIndexOf('node_modules/')
  if (i < 0) return null
  const parts = rel.slice(i + 'node_modules/'.length).split('/')
  const name = parts[0].startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0]
  return rel.slice(0, i) + 'node_modules/' + name
}

function findPackageDir(name) {
  const direct = path.join(ROOT, 'node_modules', name)
  if (fs.existsSync(path.join(direct, 'package.json'))) return direct
  // Nested install (e.g. node_modules/expo/node_modules/<name>): search one and two levels down.
  const nm = path.join(ROOT, 'node_modules')
  for (const top of fs.readdirSync(nm)) {
    const owners = top.startsWith('@') ? fs.readdirSync(path.join(nm, top)).map((s) => path.join(top, s)) : [top]
    for (const owner of owners) {
      const nested = path.join(nm, owner, 'node_modules', name)
      if (fs.existsSync(path.join(nested, 'package.json'))) return nested
    }
  }
  throw new Error(`licences: cannot locate autolinked package ${name}`)
}

function autolinked(platform) {
  const dirs = new Set()
  const expo = JSON.parse(
    execFileSync('npx', ['expo-modules-autolinking', 'resolve', '-p', platform, '--json'], { cwd: ROOT, encoding: 'utf8' })
  )
  for (const m of expo.modules) {
    // First-party local Expo modules (modules/<name>) are our code, not third-party notices.
    if (fs.existsSync(path.join(ROOT, 'modules', m.packageName, 'expo-module.config.json'))) continue
    dirs.add(path.relative(ROOT, fs.realpathSync(findPackageDir(m.packageName))))
  }
  const rn = JSON.parse(
    execFileSync('npx', ['expo-modules-autolinking', 'react-native-config', '-p', platform, '--json'], { cwd: ROOT, encoding: 'utf8' })
  )
  for (const dep of Object.values(rn.dependencies)) {
    if (dep.platforms?.[platform]) dirs.add(path.relative(ROOT, fs.realpathSync(dep.root)))
  }
  return dirs
}

// ---------- 1. lockfile scan ----------
const prod = JSON.parse(execFileSync('npm', ['query', '.prod'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }))
const failures = []
const review = new Map()
for (const p of prod) {
  if (!p.location) continue // the app itself
  const lic = licenseString(p)
  const verdict = classify(lic)
  if (verdict === 'copyleft' || verdict === 'unlicensed') failures.push(`${p.name}@${p.version} (${lic ?? 'no licence'}) at ${p.location}`)
  if (verdict === 'review') review.set(`${p.name}@${p.version}`, lic)
}
console.log(`licence scan: ${prod.length - 1} production packages from the lockfile`)
if (review.size > 0) {
  console.log(`licence scan: ${review.size} outside the cleared list (not copyleft; listed for Legal):`)
  for (const [k, v] of [...review].sort()) console.log(`  - ${k}: ${v}`)
}
if (failures.length > 0) {
  console.error(`licence scan: FAIL, ${failures.length} copyleft/unlicensed package(s) need Legal clearance:`)
  for (const f of failures) console.error(`  - ${f}`)
  process.exit(1)
}

// ---------- 2. bundled set ----------
const maps = []
function walk(dir) {
  if (!fs.existsSync(dir)) return
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p)
    else if (e.name.endsWith('.map')) maps.push(p)
  }
}
walk(exportDir)
const platformsSeen = new Set(maps.map((m) => (m.includes(`${path.sep}android${path.sep}`) ? 'android' : m.includes(`${path.sep}ios${path.sep}`) ? 'ios' : 'other')))
if (!platformsSeen.has('android') || !platformsSeen.has('ios')) {
  console.error(`licences: need android and ios source maps in ${path.relative(ROOT, exportDir)} (run expo export --source-maps first)`)
  process.exit(1)
}

const dirs = new Set([path.join('src/hermes/shared')])
for (const m of maps) {
  for (const source of readJson(m).sources) {
    const dir = packageDirFromSource(source)
    if (dir) dirs.add(dir)
  }
}
for (const platform of ['android', 'ios']) for (const d of autolinked(platform)) dirs.add(d)

// ---------- 3. notices ----------
const byKey = new Map()
for (const dir of dirs) {
  const abs = path.join(ROOT, dir)
  const pkgFile = path.join(abs, 'package.json')
  if (!fs.existsSync(pkgFile)) continue
  const pkg = readJson(pkgFile)
  if (!pkg.name || pkg.name === 'hq') continue
  const license = licenseString(pkg) ?? 'UNKNOWN'
  const verdict = classify(license)
  if (verdict === 'copyleft' || verdict === 'unlicensed') {
    console.error(`licences: FAIL, bundled ${pkg.name}@${pkg.version} has licence "${license}"`)
    process.exit(1)
  }
  // The vendored package is version 0.0.0 upstream; show the Hermes release it is pinned to.
  const version = pkg.name === HERMES ? readJson(path.join(abs, 'VENDOR.json')).tag : pkg.version
  byKey.set(`${pkg.name}@${version}`, { name: pkg.name, version, license, text: licenceText(abs, pkg) })
}

// Bundled font files (D0): not npm packages, so each family directory carries a FONT.json
// (name, version, licence, source) next to its licence text (OFL.txt). SIL OFL 1.1 is a
// font-only licence that permits bundling in an app; it is listed, not scanned as a package.
const FONTS_DIR = path.join(ROOT, 'assets/fonts')
if (fs.existsSync(FONTS_DIR)) {
  for (const fam of fs.readdirSync(FONTS_DIR, { withFileTypes: true }).filter((e) => e.isDirectory())) {
    const dir = path.join(FONTS_DIR, fam.name)
    const metaFile = path.join(dir, 'FONT.json')
    const textFile = path.join(dir, 'OFL.txt')
    if (!fs.existsSync(metaFile) || !fs.existsSync(textFile)) {
      console.error(`licences: FAIL, assets/fonts/${fam.name} needs FONT.json and OFL.txt`)
      process.exit(1)
    }
    const meta = readJson(metaFile)
    const text = fs.readFileSync(textFile, 'utf8').replace(/\r\n/g, '\n').trim()
    byKey.set(`${meta.name}@${meta.version}`, { name: meta.name, version: meta.version, license: meta.license, text })
  }
}

const hermes = [...byKey.values()].find((p) => p.name === HERMES)
if (!hermes || !hermes.text.includes('Copyright (c) 2025 Nous Research')) {
  console.error('licences: FAIL, the Hermes (Nous Research MIT) notice is missing')
  process.exit(1)
}

const packages = [...byKey.values()].sort((a, b) => (a.name === HERMES ? -1 : b.name === HERMES ? 1 : `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`)))
const texts = []
const textIndex = new Map()
const out = {
  generatedBy: 'scripts/licences.mjs',
  packages: packages.map((p) => {
    if (!textIndex.has(p.text)) {
      textIndex.set(p.text, texts.length)
      texts.push(p.text)
    }
    return { name: p.name, version: p.version, license: p.license, text: textIndex.get(p.text) }
  }),
  texts
}
const json = JSON.stringify(out, null, 1) + '\n'

let txt = 'THIRD-PARTY NOTICES\n\nThis file is generated by scripts/licences.mjs. Do not edit.\n'
txt += `It lists the ${packages.length} open-source packages bundled in the HQ app (JavaScript bundle, autolinked native modules and font files).\n`
for (const p of packages) {
  txt += `\n${'='.repeat(78)}\n${p.name}@${p.version} (${p.license})\n${'='.repeat(78)}\n\n${p.text}\n`
}

if (mode === 'write') {
  fs.writeFileSync(NOTICES_JSON, json)
  fs.writeFileSync(NOTICES_TXT, txt)
  console.log(`licences: wrote ${packages.length} packages, ${texts.length} distinct licence texts`)
} else {
  const stale = []
  if (!fs.existsSync(NOTICES_JSON) || fs.readFileSync(NOTICES_JSON, 'utf8') !== json) stale.push(path.relative(ROOT, NOTICES_JSON))
  if (!fs.existsSync(NOTICES_TXT) || fs.readFileSync(NOTICES_TXT, 'utf8') !== txt) stale.push(path.relative(ROOT, NOTICES_TXT))
  if (stale.length > 0) {
    console.error(`licences: FAIL, stale ${stale.join(', ')}. Run: node scripts/licences.mjs --write`)
    process.exit(1)
  }
  console.log(`licences: OK, ${packages.length} bundled packages, notices up to date`)
}
