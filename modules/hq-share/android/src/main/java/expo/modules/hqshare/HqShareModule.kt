package expo.modules.hqshare

import android.content.Context
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * JS side of the share target: hand over (and forget) the one pending draft staged by
 * ShareTargetActivity. The JSON is re-validated in src/platform/share-intake.ts.
 */
class HqShareModule : Module() {
  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  override fun definition() = ModuleDefinition {
    Name("HqShare")

    Function("takePending") { ShareIntake.takePending(context) }

    Function("discardAll") { ShareIntake.discardAll(context) }
  }
}
