import ExpoModulesCore

final class MediaUnsupportedException: Exception {
  override var reason: String {
    "Agent media previews, Share and Save are Android only until the iOS media slice"
  }
}

// iOS stub (D6). Same JS API as the Android module; every call rejects, so the app shows the file
// card instead of a preview and offers no Share or Save until the iOS media slice.
public class HqMediaModule: Module {
  public func definition() -> ModuleDefinition {
    Name("HqMedia")

    Constant("sdkInt") { () -> Int in
      return 0
    }

    AsyncFunction("renderPdfPage") { (_: String, _: Int, _: Int, _: String) throws -> [String: Int] in
      throw MediaUnsupportedException()
    }

    AsyncFunction("share") { (_: String, _: String, _: String) throws in
      throw MediaUnsupportedException()
    }

    AsyncFunction("saveToCollection") { (_: String, _: String, _: String, _: String) throws -> String in
      throw MediaUnsupportedException()
    }
  }
}
