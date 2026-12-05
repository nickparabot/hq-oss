# iOS stub for the A1 device-security readout (D6: iOS deferred). The real Secure Enclave
# readout lands with I2. Present so the module links on both platforms (G3).
Pod::Spec.new do |s|
  s.name           = 'HqDeviceInfo'
  s.version        = '0.1.0'
  s.summary        = 'HQ device security readout (iOS stub)'
  s.description    = 'HQ device security readout. iOS stub until slice I2.'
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
