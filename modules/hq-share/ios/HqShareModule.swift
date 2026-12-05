import ExpoModulesCore

// iOS stub (D6). Same JS API as the Android module; the share extension is slice I4.
public class HqShareModule: Module {
  public func definition() -> ModuleDefinition {
    Name("HqShare")

    Function("takePending") { () -> String? in
      return nil
    }

    Function("discardAll") { () -> Void in
    }
  }
}
