# iOS stub for the A5 share target (D6: iOS deferred). The share extension is slice I4.
# Present so the module links on both platforms (G3).
Pod::Spec.new do |s|
  s.name           = 'HqShare'
  s.version        = '0.1.0'
  s.summary        = 'HQ share intake (iOS stub)'
  s.description    = 'HQ share intake. iOS stub until slice I4 (share extension).'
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
