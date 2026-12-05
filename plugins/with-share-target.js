// PRD AC-37 / D-6 (Security SR-20 as amended): the share target. Adds exactly ONE exported
// activity, modules/hq-share's ShareTargetActivity, with exactly one ACTION_SEND intent filter
// for text/*, image/* and application/*. It only stages a draft: it never sends, pairs, answers a
// decision or opens a URL. No SEND_MULTIPLE, no VIEW, no BROWSABLE, no data scheme.
//
// Declared in the APP manifest (not the module's library manifest) so the prebuild guard rail in
// scripts/guardrails.mjs sees it and can pin it: exported components = the launcher + this one.
const { withAndroidManifest, AndroidConfig } = require('expo/config-plugins')

const ACTIVITY = 'expo.modules.hqshare.ShareTargetActivity'
const MIME_TYPES = ['text/*', 'image/*', 'application/*']

function addShareTarget(manifest) {
  const app = AndroidConfig.Manifest.getMainApplicationOrThrow(manifest)
  app.activity = (app.activity ?? []).filter((a) => a.$?.['android:name'] !== ACTIVITY)
  app.activity.push({
    $: {
      'android:name': ACTIVITY,
      'android:exported': 'true',
      'android:theme': '@android:style/Theme.Translucent.NoTitleBar',
      'android:excludeFromRecents': 'true',
      'android:noHistory': 'true',
      'android:taskAffinity': '',
      'android:label': '@string/app_name'
    },
    'intent-filter': [
      {
        action: [{ $: { 'android:name': 'android.intent.action.SEND' } }],
        category: [{ $: { 'android:name': 'android.intent.category.DEFAULT' } }],
        data: MIME_TYPES.map((t) => ({ $: { 'android:mimeType': t } }))
      }
    ]
  })
  return manifest
}

function withShareTarget(config) {
  return withAndroidManifest(config, (cfg) => {
    cfg.modResults = addShareTarget(cfg.modResults)
    return cfg
  })
}

module.exports = withShareTarget
module.exports.addShareTarget = addShareTarget
module.exports.ACTIVITY = ACTIVITY
module.exports.MIME_TYPES = MIME_TYPES
