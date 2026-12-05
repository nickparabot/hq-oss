// eslint-disable-next-line @typescript-eslint/no-require-imports
const { statements, parseArgs } = require('./assetlinks.js') as {
  statements: (apps: { pkg: string; sha256: string }[]) => unknown[]
  parseArgs: (argv: string[]) => { pkg: string; sha256: string }[]
}

const FP = Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(2, '0').toUpperCase()).join(':')

describe('scripts/assetlinks.js', () => {
  it('builds one handle_all_urls statement per package', () => {
    const out = statements(parseArgs(['--app', `com.example.hq.preview=${FP.toLowerCase()}`, '--app', `com.example.hq.dev=${FP}`]))
    expect(out).toEqual([
      { relation: ['delegate_permission/common.handle_all_urls'], target: { namespace: 'android_app', package_name: 'com.example.hq.preview', sha256_cert_fingerprints: [FP] } },
      { relation: ['delegate_permission/common.handle_all_urls'], target: { namespace: 'android_app', package_name: 'com.example.hq.dev', sha256_cert_fingerprints: [FP] } }
    ])
  })

  it('accepts the locked production id and refuses placeholder ids, unknown packages and bad fingerprints', () => {
    expect(statements([{ pkg: 'com.example.hq', sha256: FP }])).toEqual([
      { relation: ['delegate_permission/common.handle_all_urls'], target: { namespace: 'android_app', package_name: 'com.example.hq', sha256_cert_fingerprints: [FP] } }
    ])
    expect(() => statements([{ pkg: 'com.example.hq.placeholder', sha256: FP }])).toThrow(/placeholder/)
    expect(() => statements([{ pkg: 'com.evil.app', sha256: FP }])).toThrow(/unknown package/)
    expect(() => statements([{ pkg: 'com.example.hq.dev', sha256: 'AB:CD' }])).toThrow(/fingerprint/)
    expect(() => statements([])).toThrow()
    expect(() => parseArgs(['--host', 'x'])).toThrow()
  })
})
