# iOS stub for hq-auth-tab (D6: iOS deferred). ASWebAuthenticationSession behind the same TS API
# is an I-slice. Present so the module links on both platforms (G3).
Pod::Spec.new do |s|
  s.name           = 'HqAuthTab'
  s.version        = '0.1.0'
  s.summary        = 'HQ Visa sign-in browser tab (iOS stub)'
  s.description    = 'HQ sign-in with Muchiround Visa. iOS stub that throws NotImplemented until an I-slice.'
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
