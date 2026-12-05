package expo.modules.hqshare

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.view.WindowManager

/**
 * The share target (PRD AC-37, D-6). The ONE exported component besides the launcher; declared by
 * plugins/with-share-target.js and pinned by scripts/guardrails.mjs (prebuild android).
 *
 * It shows nothing. It stages the shared item as a pending draft (ShareIntake, off the main thread:
 * a cloud provider may stream the file slowly), then opens HQ through its own launcher intent:
 * a fresh intent, with nothing from the caller's intent forwarded. HQ's JS side picks the draft
 * up and the user chooses a backend and profile. Nothing is sent from here, ever.
 */
class ShareTargetActivity : Activity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    // SR-21: no frame of ours is ever capturable, even this transparent one.
    window.setFlags(WindowManager.LayoutParams.FLAG_SECURE, WindowManager.LayoutParams.FLAG_SECURE)
    super.onCreate(savedInstanceState)
    if (savedInstanceState != null) {
      finish()
      return
    }
    val incoming = intent
    // The caller's intent is read once, here, and dropped.
    setIntent(Intent())
    val app = applicationContext
    Thread {
      ShareIntake.accept(app, incoming)
      runOnUiThread {
        val launch = packageManager.getLaunchIntentForPackage(packageName)
        if (launch != null) {
          launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED)
          startActivity(launch)
        }
        finish()
      }
    }.start()
  }
}
