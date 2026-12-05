import ExpoModulesCore

// iOS stub (D6). Same JS API as the Android module. ASWebAuthenticationSession with an https
// callback is an I-slice; until then sign-in with Muchiround Visa is Android only.
final class AuthTabNotImplementedException: Exception {
  override var code: String { "not_implemented" }
  override var reason: String { "hq-auth-tab is not implemented on iOS yet (I-slice)" }
}

public class HqAuthTabModule: Module {
  public func definition() -> ModuleDefinition {
    Name("HqAuthTab")

    Function("getSupport") { () -> [String: Any] in
      return ["platform": "ios", "implemented": false, "customTabs": false, "authTab": false]
    }

    AsyncFunction("authenticate") { (_: String, _: String, _: String) throws -> [String: Any] in
      throw AuthTabNotImplementedException()
    }
  }
}
