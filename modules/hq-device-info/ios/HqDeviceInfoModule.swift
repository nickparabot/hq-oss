import ExpoModulesCore
import LocalAuthentication
import Security
import UIKit

/**
 * A1 device-security readout, iOS side (BRIEF rule 11, feasibility §9b A1/A2, slice I2).
 *
 * getSecurityInfo(): LAContext biometric availability in the same vocabulary the Android
 * module uses (biometricStrong == "available" means a strong biometric is enrolled), the
 * biometry type, whether this device has a Secure Enclave, plus system version and
 * hardware identifier. No prompt is shown: canEvaluatePolicy only asks whether the
 * policy *could* be evaluated.
 *
 * probeHardwareKey(): generates a throwaway P-256 signing key inside the Secure Enclave
 * (kSecAttrTokenIDSecureEnclave), times 5 ECDSA-SHA256 signatures (SA-4 asks S0 to
 * measure hardware signing latency), then deletes the key. No key survives the call,
 * nothing it signs leaves the device, and the key requires no user presence so no Face ID
 * sheet appears.
 *
 * The Simulator has no Secure Enclave, so probeHardwareKey() reports
 * secure_enclave_unavailable there rather than pretending to have measured hardware.
 */
public class HqDeviceInfoModule: Module {
  private static let probeTag = "app.hq.deviceinfo.probe"

  public func definition() -> ModuleDefinition {
    Name("HqDeviceInfo")

    Function("getSecurityInfo") { () -> [String: Any] in
      let biometrics = HqDeviceInfoModule.biometrics()
      return [
        "platform": "ios",
        "implemented": true,
        "release": UIDevice.current.systemVersion,
        "manufacturer": "Apple",
        "model": HqDeviceInfoModule.hardwareIdentifier(),
        "biometricStrong": biometrics.status,
        "biometryType": biometrics.type,
        "secureEnclaveAvailable": HqDeviceInfoModule.hasSecureEnclave()
      ]
    }

    AsyncFunction("probeHardwareKey") { () -> [String: Any] in
      return HqDeviceInfoModule.probeSecureEnclaveKey()
    }
  }

  /// Biometric availability in the Android module's vocabulary, plus the iOS biometry type.
  private static func biometrics() -> (status: String, type: String) {
    let context = LAContext()
    var error: NSError?
    let available = context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &error)
    let type = biometryName(context.biometryType)
    if available { return ("available", type) }
    guard let code = (error?.code).flatMap({ LAError.Code(rawValue: $0) }) else { return ("unknown", type) }
    switch code {
    case .biometryNotEnrolled:
      return ("none_enrolled", type)
    case .biometryNotAvailable:
      return ("no_hardware", type)
    case .passcodeNotSet:
      return ("passcode_not_set", type)
    default:
      return ("unknown", type)
    }
  }

  private static func biometryName(_ type: LABiometryType) -> String {
    switch type {
    case .faceID: return "face"
    case .touchID: return "touch"
    case .opticID: return "optic"
    default: return "none"
    }
  }

  /// Every iOS device that can run this app has a Secure Enclave (A7 and later); the
  /// Simulator does not. A per-device probe still happens in probeHardwareKey().
  private static func hasSecureEnclave() -> Bool {
    #if targetEnvironment(simulator)
    return false
    #else
    return true
    #endif
  }

  /// Hardware identifier (e.g. "iPhone17,1"), the iOS parallel of Build.MODEL.
  private static func hardwareIdentifier() -> String {
    var systemInfo = utsname()
    uname(&systemInfo)
    let machine = withUnsafeBytes(of: &systemInfo.machine) { raw in
      String(decoding: raw.prefix { $0 != 0 }, as: UTF8.self)
    }
    return machine.isEmpty ? "unknown" : machine
  }

  private static func probeTagData() -> Data {
    return Data(probeTag.utf8)
  }

  private static func baseQuery() -> [String: Any] {
    return [
      kSecClass as String: kSecClassKey,
      kSecAttrApplicationTag as String: probeTagData(),
      kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom
    ]
  }

  private static func deleteProbeKey() {
    SecItemDelete(baseQuery() as CFDictionary)
  }

  private static func nowNanos() -> UInt64 {
    return DispatchTime.now().uptimeNanoseconds
  }

  private static func millis(_ from: UInt64, _ to: UInt64) -> Double {
    return Double(to - from) / 1_000_000.0
  }

  private static func probeSecureEnclaveKey() -> [String: Any] {
    if !hasSecureEnclave() {
      return ["ok": false, "error": "secure_enclave_unavailable"]
    }

    deleteProbeKey()

    let attributes: [String: Any] = [
      kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
      kSecAttrKeySizeInBits as String: 256,
      kSecAttrTokenID as String: kSecAttrTokenIDSecureEnclave,
      kSecPrivateKeyAttrs as String: [
        kSecAttrIsPermanent as String: true,
        kSecAttrApplicationTag as String: probeTagData(),
        // privateKeyUsage only: signing must not raise a user-presence prompt.
        kSecAttrAccessControl as String: SecAccessControlCreateWithFlags(
          nil,
          kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
          SecAccessControlCreateFlags.privateKeyUsage,
          nil
        ) as Any
      ]
    ]

    var error: Unmanaged<CFError>?
    let generateStart = nowNanos()
    guard let key = SecKeyCreateRandomKey(attributes as CFDictionary, &error) else {
      deleteProbeKey()
      return ["ok": false, "error": "secure_enclave_unavailable"]
    }
    let generateMs = millis(generateStart, nowNanos())

    defer { deleteProbeKey() }

    let payload = Data((0..<128).map { UInt8($0) })
    var signMs: [Double] = []
    for _ in 0..<5 {
      let signStart = nowNanos()
      guard SecKeyCreateSignature(
        key,
        SecKeyAlgorithm.ecdsaSignatureMessageX962SHA256,
        payload as CFData,
        &error
      ) != nil else {
        return ["ok": false, "error": "secure_enclave_sign_failed"]
      }
      signMs.append(millis(signStart, nowNanos()))
    }
    signMs.sort()

    return [
      "ok": true,
      // iOS has no TEE/StrongBox split: a Secure Enclave key is dedicated hardware.
      "securityLevel": "secure_hardware",
      "generateMs": generateMs,
      "signMsMedian": signMs[2],
      "signMsMax": signMs[4]
    ]
  }
}
