// HQ D11 A-V1 (spec AC-86, spike section 1, SR-20): the Android side of "Sign in with Muchiround
// Visa" that is not code.
//
// The native module (modules/hq-auth-tab) opens Visa in an Auth Tab. On Chrome 137+ the Auth Tab
// returns the https redirect `https://<linkHost>/app/auth/callback` through the Activity Result
// API after Chrome has checked Digital Asset Links for that host: no intent filter is needed.
//
// The fallback is a Custom Tab, where the redirect can only come back as a verified App Link. So
// this plugin adds `pathPrefix /app/auth/` to the EXISTING autoVerify filter for the push-tap App
// Link (`https://<linkHost>/app/e/`, AC-81) on MainActivity. Same host, same exported activity, no
// new filter, no scheme: the exported surface does not grow (Anton to confirm, spec FU-2).
// app/+native-intent.tsx keeps such a URL out of the router; only the module reads it.
//
// Without HQ_APP_LINK_HOST the build has no App Link and no Visa redirect, and this plugin does
// nothing (the sign-in screen says the build can't sign in). With it, a missing App Link filter
// fails the prebuild: a silent skip would ship a build whose fallback can never finish.
// scripts/guardrails.mjs (prebuild android) checks the result.
const { withAndroidManifest, AndroidConfig } = require('expo/config-plugins')

const AUTH_PREFIX = '/app/auth/'
const PUSH_PREFIX = '/app/e/'

function isPushAppLink(filter, linkHost) {
  const datas = filter.data ?? []
  return (
    filter.$?.['android:autoVerify'] === 'true' &&
    datas.some((d) => d.$?.['android:scheme'] === 'https' && d.$?.['android:host'] === linkHost && d.$?.['android:pathPrefix'] === PUSH_PREFIX)
  )
}

function addAuthPath(manifest, linkHost) {
  if (!linkHost) return manifest
  const main = AndroidConfig.Manifest.getMainActivityOrThrow(manifest)
  const filters = (main['intent-filter'] ?? []).filter((f) => isPushAppLink(f, linkHost))
  if (filters.length !== 1) {
    throw new Error(`with-visa-auth-tab: expected exactly one verified App Link filter for https://${linkHost}${PUSH_PREFIX} on MainActivity, found ${filters.length}`)
  }
  const f = filters[0]
  const has = (f.data ?? []).some((d) => d.$?.['android:pathPrefix'] === AUTH_PREFIX)
  if (!has) f.data.push({ $: { 'android:scheme': 'https', 'android:host': linkHost, 'android:pathPrefix': AUTH_PREFIX } })
  return manifest
}

function withVisaAuthTab(config, props = {}) {
  const linkHost = props.linkHost
  return withAndroidManifest(config, (cfg) => {
    cfg.modResults = addAuthPath(cfg.modResults, linkHost)
    return cfg
  })
}

module.exports = withVisaAuthTab
module.exports.addAuthPath = addAuthPath
module.exports.AUTH_PREFIX = AUTH_PREFIX
