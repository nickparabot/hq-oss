// Anton D3 N-4 (SR-MC-7): Share hands other apps a content:// URI from HQ's OWN FileProvider,
// modules/hq-media's HqShareFileProvider, whose paths (res/xml/hq_share_paths.xml in the module)
// cover only cacheDirectory/hq-share/. Not exported, grantUriPermissions (temporary per-URI grants).
// expo-file-system's FileSystemFileProvider (whole of files/ and cache/) is no longer used for Share.
//
// Declared in the APP manifest (not the module's library manifest) so the prebuild guard rail in
// scripts/guardrails.mjs sees it and can pin it.
const { withAndroidManifest, AndroidConfig } = require('expo/config-plugins')

const PROVIDER = 'expo.modules.hqmedia.HqShareFileProvider'
const AUTHORITY_SUFFIX = '.hqshare'
const PATHS_RESOURCE = '@xml/hq_share_paths'

function addShareProvider(manifest) {
  const app = AndroidConfig.Manifest.getMainApplicationOrThrow(manifest)
  app.provider = (app.provider ?? []).filter((p) => p.$?.['android:name'] !== PROVIDER)
  app.provider.push({
    $: {
      'android:name': PROVIDER,
      'android:authorities': `\${applicationId}${AUTHORITY_SUFFIX}`,
      'android:exported': 'false',
      'android:grantUriPermissions': 'true'
    },
    'meta-data': [{ $: { 'android:name': 'android.support.FILE_PROVIDER_PATHS', 'android:resource': PATHS_RESOURCE } }]
  })
  return manifest
}

function withMediaShareProvider(config) {
  return withAndroidManifest(config, (cfg) => {
    cfg.modResults = addShareProvider(cfg.modResults)
    return cfg
  })
}

module.exports = withMediaShareProvider
module.exports.addShareProvider = addShareProvider
module.exports.PROVIDER = PROVIDER
module.exports.AUTHORITY_SUFFIX = AUTHORITY_SUFFIX
module.exports.PATHS_RESOURCE = PATHS_RESOURCE
