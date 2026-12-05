import ExpoModulesCore

// iOS stub (D6). Same JS API as the Android module. Every key operation throws NotImplemented;
// the Secure Enclave implementation (SecKeyCreateRandomKey + kSecAttrTokenIDSecureEnclave,
// P-256 only) is slice I2.
final class NotImplementedException: Exception {
  override var code: String { "not_implemented" }
  override var reason: String { "hq-device-key is not implemented on iOS yet (I2)" }
}

public class HqDeviceKeyModule: Module {
  public func definition() -> ModuleDefinition {
    Name("HqDeviceKey")

    Function("getCapabilities") { () -> [String: Any] in
      return ["platform": "ios", "implemented": false, "deferredTo": "I2"]
    }

    Function("randomBytes") { (_: Int) throws -> String in
      throw NotImplementedException()
    }

    AsyncFunction("generateKey") { (_: String, _: String) throws -> [String: Any] in
      throw NotImplementedException()
    }

    AsyncFunction("getPublicKey") { (_: String) throws -> [String: Any]? in
      throw NotImplementedException()
    }

    AsyncFunction("deleteKey") { (_: String) throws -> Bool in
      throw NotImplementedException()
    }

    AsyncFunction("sign") { (_: String, _: String) throws -> String in
      throw NotImplementedException()
    }

    AsyncFunction("signWithBiometric") { (_: String, _: String, _: [String: String]) throws -> String in
      throw NotImplementedException()
    }

    // R-SCR-1: iOS has no FLAG_SECURE. A no-op until the iOS capture-protection slice; it never
    // reports a failure, so sensitive surfaces still render.
    AsyncFunction("setScreenSecure") { (secure: Bool) -> Bool in
      return secure
    }

    // R-SCR-1 enable gate. Not on iOS yet, so "Allow screenshots" can't be turned on there.
    AsyncFunction("confirmClass3") { (_: [String: String]) throws -> Bool in
      throw NotImplementedException()
    }
  }
}
