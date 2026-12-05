/**
 * Anton D3 N-4 (SR-MC-7): Share goes through HQ's own FileProvider. The config plugin declares it
 * not exported with per-URI grants, and its paths resource covers only cache/hq-share/. The prebuild
 * guard rail (scripts/guardrails.mjs shareProviderChecks) pins the same on the generated manifest.
 */
import fs from 'fs'
import path from 'path'

// eslint-disable-next-line @typescript-eslint/no-require-imports
const plugin = require('../../plugins/with-media-share-provider.js') as {
  addShareProvider: (m: unknown) => { manifest: { application: { provider?: { $: Record<string, string>; 'meta-data': { $: Record<string, string> }[] }[] }[] } }
  PROVIDER: string
}

const ROOT = path.resolve(__dirname, '../..')
const manifest = () => ({ manifest: { $: {}, application: [{ $: { 'android:name': '.MainApplication' }, activity: [] }] } })

describe('HQ share FileProvider (Anton D3 N-4)', () => {
  it('is declared once, not exported, with grants and the hq_share_paths resource', () => {
    const out = plugin.addShareProvider(plugin.addShareProvider(manifest()))
    const providers = out.manifest.application[0].provider ?? []
    expect(providers).toHaveLength(1)
    expect(providers[0].$).toEqual({
      'android:name': 'expo.modules.hqmedia.HqShareFileProvider',
      'android:authorities': '${applicationId}.hqshare',
      'android:exported': 'false',
      'android:grantUriPermissions': 'true'
    })
    expect(providers[0]['meta-data']).toEqual([{ $: { 'android:name': 'android.support.FILE_PROVIDER_PATHS', 'android:resource': '@xml/hq_share_paths' } }])
  })

  it('its paths are cache/hq-share/ only, and the Kotlin share call uses its authority', () => {
    const xml = fs.readFileSync(path.join(ROOT, 'modules/hq-media/android/src/main/res/xml/hq_share_paths.xml'), 'utf8').replace(/<!--[\s\S]*?-->/g, '')
    expect([...xml.matchAll(/<([a-z-]+)\b[^>]*\/>/g)].map((m) => m[0])).toEqual(['<cache-path name="hq_share" path="hq-share/" />'])
    const kt = fs.readFileSync(path.join(ROOT, 'modules/hq-media/android/src/main/java/expo/modules/hqmedia/HqMediaModule.kt'), 'utf8')
    expect(kt).toContain('FileProvider.getUriForFile(context, "${context.packageName}.hqshare", file)')
    expect(kt).toMatch(/class HqShareFileProvider : FileProvider\(\)/)
    const config = fs.readFileSync(path.join(ROOT, 'app.config.ts'), 'utf8')
    expect(config).toContain("'./plugins/with-media-share-provider.js'")
  })
})
