package expo.modules.hqauthtab

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Handler
import android.os.Looper
import androidx.activity.ComponentActivity
import androidx.activity.result.ActivityResultCallback
import androidx.activity.result.ActivityResultCaller
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.ActivityResultRegistry
import androidx.activity.result.contract.ActivityResultContract
import androidx.browser.auth.AuthTabIntent
import androidx.browser.customtabs.CustomTabsClient
import androidx.browser.customtabs.CustomTabsIntent
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * hq-auth-tab (HQ D11, slice A-V1; spec AC-86, spike section 1, Security SR-20/SR-38).
 *
 * Opens the Muchiround Visa authorize URL and returns the https redirect to JS. Never a WebView
 * (the user sees visa.ourco.example in the browser's own UI) and never a custom URL scheme.
 *
 *  - Auth Tab (androidx.browser 1.9, Chrome 137+): launched with the https redirect host + path.
 *    Chrome checks Digital Asset Links between that host and this app before it returns the
 *    redirect, and returns it through the Activity Result API, so no intent filter is involved.
 *    The launcher is registered on the activity's ActivityResultRegistry with a per-launch key
 *    (registerForActivityResult is not allowed after the activity has started) and unregistered
 *    when the result arrives.
 *  - Custom Tab fallback (a Custom Tabs browser without Auth Tab): the redirect arrives as the
 *    verified App Link `https://<linkHost>/app/auth/...` (plugins/with-visa-auth-tab.js adds that
 *    path to the existing autoVerify filter on MainActivity). It is caught in OnNewIntent. If the
 *    user comes back without it (closed the tab), the sign-in resolves as "cancel".
 *  - No Custom Tabs browser at all: rejects with no_browser (no plain-browser fallback: its
 *    redirect could not come back to the app without a scheme).
 *
 * One sign-in at a time. Results never carry anything but the redirect URL, which holds a
 * single-use code bound to a PKCE verifier that only JS memory has. Nothing here is logged.
 */
class HqAuthTabModule : Module() {
  private class Pending(
    val promise: Promise,
    val mode: String,
    val redirectHost: String,
    val redirectPath: String,
    var launcher: ActivityResultLauncher<Intent>? = null,
    var leftApp: Boolean = false
  )

  private var pending: Pending? = null
  private var seq = 0
  private val main = Handler(Looper.getMainLooper())

  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  override fun definition() = ModuleDefinition {
    Name("HqAuthTab")

    Function("getSupport") {
      val pkg = CustomTabsClient.getPackageName(context, null)
      mapOf(
        "platform" to "android",
        "implemented" to true,
        "browser" to pkg,
        "customTabs" to (pkg != null),
        "authTab" to (pkg != null && CustomTabsClient.isAuthTabSupported(context, pkg))
      )
    }

    AsyncFunction("authenticate") { url: String, redirectHost: String, redirectPath: String, promise: Promise ->
      start(url, redirectHost, redirectPath, promise)
    }.runOnQueue(Queues.MAIN)

    // Custom Tab mode: the verified App Link brings the redirect back to MainActivity.
    OnNewIntent { intent -> onCallbackIntent(intent) }

    // Custom Tab mode: back in the app without a redirect = the user closed the tab. onNewIntent
    // runs before onResume, so a real redirect has already resolved the sign-in by now.
    OnActivityEntersBackground {
      pending?.let { if (it.mode == MODE_CUSTOM_TAB) it.leftApp = true }
    }
    OnActivityEntersForeground {
      val p = pending
      if (p != null && p.mode == MODE_CUSTOM_TAB && p.leftApp) {
        main.postDelayed({ if (pending === p) finish(p, mapOf("type" to "cancel", "mode" to p.mode)) }, CANCEL_GRACE_MS)
      }
    }

    // The activity (and the registry the Auth Tab result would come back to) is gone.
    OnActivityDestroys {
      pending?.let { fail(it, AuthTabError("interrupted", "the app was closed during sign-in")) }
    }
    OnDestroy {
      pending?.let { fail(it, AuthTabError("interrupted", "the app was closed during sign-in")) }
    }
  }

  private fun start(url: String, redirectHost: String, redirectPath: String, promise: Promise) {
    try {
      if (pending != null) throw AuthTabError("busy", "a sign-in is already open")
      val uri = Uri.parse(url)
      if (!RedirectMatch.validAuthorizeUrl(uri.scheme, uri.host)) throw AuthTabError("bad_url", "the sign-in URL must be https")
      if (!RedirectMatch.validHost(redirectHost) || !RedirectMatch.validPath(redirectPath)) throw AuthTabError("bad_redirect", "unexpected redirect host or path")
      val activity = appContext.currentActivity as? ComponentActivity ?: throw AuthTabError("no_activity", "no activity to open the sign-in from")
      val pkg = CustomTabsClient.getPackageName(activity, null) ?: throw AuthTabError("no_browser", "no browser that supports Custom Tabs")

      if (CustomTabsClient.isAuthTabSupported(activity, pkg)) {
        val p = Pending(promise, MODE_AUTH_TAB, redirectHost, redirectPath)
        val key = "hq.visa.authtab.${++seq}"
        // registerActivityResultLauncher takes an ActivityResultCaller; this one registers on the
        // activity's registry directly, which is allowed at any lifecycle state.
        val caller = object : ActivityResultCaller {
          override fun <I, O> registerForActivityResult(contract: ActivityResultContract<I, O>, callback: ActivityResultCallback<O>): ActivityResultLauncher<I> =
            activity.activityResultRegistry.register(key, contract, callback)

          override fun <I, O> registerForActivityResult(contract: ActivityResultContract<I, O>, registry: ActivityResultRegistry, callback: ActivityResultCallback<O>): ActivityResultLauncher<I> =
            registry.register(key, contract, callback)
        }
        val launcher = AuthTabIntent.registerActivityResultLauncher(caller) { result -> onAuthTabResult(p, result) }
        p.launcher = launcher
        pending = p
        val intent = AuthTabIntent.Builder().build()
        intent.intent.setPackage(pkg)
        intent.launch(launcher, uri, redirectHost, redirectPath)
      } else {
        val p = Pending(promise, MODE_CUSTOM_TAB, redirectHost, redirectPath)
        pending = p
        val intent = CustomTabsIntent.Builder().setShareState(CustomTabsIntent.SHARE_STATE_OFF).build()
        intent.intent.setPackage(pkg)
        intent.launchUrl(activity, uri)
      }
    } catch (e: CodedException) {
      pending?.let { if (it.promise === promise) clear(it) }
      promise.reject(e)
    } catch (e: Exception) {
      pending?.let { if (it.promise === promise) clear(it) }
      promise.reject(AuthTabError("launch_failed", e.javaClass.simpleName))
    }
  }

  private fun onAuthTabResult(p: Pending, result: AuthTabIntent.AuthResult) {
    if (pending !== p) return
    val type = when (result.resultCode) {
      AuthTabIntent.RESULT_OK -> "success"
      AuthTabIntent.RESULT_CANCELED -> "cancel"
      AuthTabIntent.RESULT_VERIFICATION_FAILED -> "verification_failed"
      AuthTabIntent.RESULT_VERIFICATION_TIMED_OUT -> "verification_timed_out"
      else -> "unknown"
    }
    val uri = result.resultUri
    if (type == "success" && uri != null) {
      finish(p, mapOf("type" to "success", "url" to uri.toString(), "mode" to p.mode))
    } else {
      finish(p, mapOf("type" to (if (type == "success") "unknown" else type), "mode" to p.mode))
    }
  }

  private fun onCallbackIntent(intent: Intent) {
    val p = pending ?: return
    if (p.mode != MODE_CUSTOM_TAB || intent.action != Intent.ACTION_VIEW) return
    val data = intent.data ?: return
    if (!RedirectMatch.isCallback(data.scheme, data.host, data.port, data.userInfo, data.path, p.redirectHost, p.redirectPath)) return
    finish(p, mapOf("type" to "success", "url" to data.toString(), "mode" to p.mode))
  }

  private fun clear(p: Pending) {
    if (pending === p) pending = null
    p.launcher?.unregister()
    p.launcher = null
  }

  private fun finish(p: Pending, result: Map<String, Any?>) {
    clear(p)
    p.promise.resolve(result)
  }

  private fun fail(p: Pending, e: CodedException) {
    clear(p)
    p.promise.reject(e)
  }

  companion object {
    private const val MODE_AUTH_TAB = "auth_tab"
    private const val MODE_CUSTOM_TAB = "custom_tab"
    private const val CANCEL_GRACE_MS = 600L
  }
}

class AuthTabError(code: String, message: String) : CodedException(code, message, null)
