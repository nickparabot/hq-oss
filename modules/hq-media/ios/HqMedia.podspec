# iOS stub for the D3 agent media module (D6: iOS deferred). Same JS API; rejects every call.
# Present so the module links on both platforms (G3).
Pod::Spec.new do |s|
  s.name           = 'HqMedia'
  s.version        = '0.1.0'
  s.summary        = 'HQ agent media (iOS stub)'
  s.description    = 'HQ agent media: PDF pages, Share, Save. iOS stub until the iOS slices.'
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
