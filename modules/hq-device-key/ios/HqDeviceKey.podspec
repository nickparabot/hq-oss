# iOS stub for hq-device-key (D6: iOS deferred). The Secure Enclave implementation behind the
# same TS API is slice I2. Present so the module links on both platforms (G3).
Pod::Spec.new do |s|
  s.name           = 'HqDeviceKey'
  s.version        = '0.1.0'
  s.summary        = 'HQ hardware device key (iOS stub)'
  s.description    = 'HQ hardware device key. iOS stub that throws NotImplemented until slice I2.'
  s.license        = 'UNLICENSED'
  s.author         = 'Muchiround LLC'
  s.homepage       = 'https://github.com/example-org/hq'
  s.platforms      = { :ios => '16.4' }
  s.swift_version  = '5.9'
  s.source         = { git: 'https://github.com/example-org/hq.git' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.source_files = "**/*.{h,m,swift}"
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }
end
