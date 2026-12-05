// G6: no UIBackgroundModes on iOS. expo-task-manager's own config plugin always adds `fetch`
// (iOS background fetch), which HQ never uses: on Android the task only receives FCM data
// messages, and iOS push (APNs, remote-notification, the Notification Service Extension) is I3.
// This strips `fetch` and drops the key when nothing is left. Listed FIRST in app.config.ts
// plugins: Info.plist mods run last-registered-first, so the first one listed runs last.
// scripts/guardrails.mjs (prebuild ios) checks the result.
const { withInfoPlist } = require('expo/config-plugins')

module.exports = function withNoIosBackgroundModes(config) {
  return withInfoPlist(config, (c) => {
    const modes = Array.isArray(c.modResults.UIBackgroundModes) ? c.modResults.UIBackgroundModes.filter((m) => m !== 'fetch') : []
    if (modes.length) c.modResults.UIBackgroundModes = modes
    else delete c.modResults.UIBackgroundModes
    return c
  })
}
