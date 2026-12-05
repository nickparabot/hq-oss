package expo.modules.hqdevicekey

import android.annotation.TargetApi
import android.content.Context
import android.content.pm.PackageManager
import android.hardware.biometrics.BiometricManager
import android.hardware.biometrics.BiometricPrompt
import android.os.Build
import android.os.CancellationSignal
import android.os.Handler
import android.os.Looper
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyInfo
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import android.security.keystore.StrongBoxUnavailableException
import android.security.keystore.UserNotAuthenticatedException
import android.util.Base64
import android.view.Choreographer
import android.view.WindowManager
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.math.BigInteger
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.SecureRandom
import java.security.Signature
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec

/**
 * hq-device-key (feasibility §9b A2, Security B.2.3, B.2.6, SR-3, SR-12, guard rail G5).
 *
 * Hardware-bound P-256 (ES256) keys in the Android Keystore. StrongBox when the device has it,
 * the TEE otherwise. A key whose level is not on the hardware allow-list (KeySecurityLevel:
 * software, unknown, or a KeyInfo read that failed) is deleted and refused. Private keys are
 * non-exportable and never enter this process: only public coordinates and signatures leave.
 *
 * Two kinds of key, one alias each (aliases are per backend, SR-24):
 *  - "transport" (hq.t.<id>): no per-use auth. Signs the <=60 s hq-device+jwt bearer tokens.
 *  - "approval"  (hq.a.<id>): per-use Class 3 biometric (BIOMETRIC_STRONG only, no PIN fallback,
 *    invalidated when biometric enrolment changes). Used only through signWithBiometric(), which
 *    shows a BiometricPrompt bound to a CryptoObject, so a signature exists only after a real
 *    Class 3 authentication. Gates pairing and, later, high-risk approvals (B.2.6).
 *
 * Signatures are returned as raw r||s (64 bytes, base64url), the JWS ES256 form. Error codes are
 * stable strings; messages never carry key material or the signed payload.
 *
 * FLAG_SECURE (SR-21): plugins/with-secure-window.js sets it app-wide in MainActivity.onCreate,
 * before the first frame (Security A2 review N-3). R-SCR-1 adds setScreenSecure(), the ONLY native
 * code that may clear it, called ONLY by src/platform/screen-security.ts when the user has turned
 * "Allow screenshots" on and no sensitive surface is open (guard rail SR-21, scripts/guardrails).
 * confirmClass3() is the R-SCR-1 enable gate: the same CryptoObject-bound Class 3 BiometricPrompt
 * as signWithBiometric, on a device-level key (SETTINGS_ALIAS) that JS can't name or delete.
 */
class HqDeviceKeyModule : Module() {
  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  override fun definition() = ModuleDefinition {
    Name("HqDeviceKey")

    Function("getCapabilities") {
      mapOf(
        "platform" to "android",
        "implemented" to true,
        "sdkInt" to Build.VERSION.SDK_INT,
        "strongBox" to hasStrongBox(),
        "biometricStrong" to biometricStrongStatus(),
        "model" to Build.MODEL,
        "manufacturer" to Build.MANUFACTURER
      )
    }

    Function("randomBytes") { length: Int ->
      if (length < 1 || length > 1024) throw KeyError("bad_length", "randomBytes length must be 1..1024")
      val bytes = ByteArray(length)
      SecureRandom().nextBytes(bytes)
      b64url(bytes)
    }

    AsyncFunction("generateKey") { alias: String, kind: String ->
      checkAlias(alias, kind)
      if (Build.VERSION.SDK_INT < 28) throw KeyError("api_below_28", "hardware P-256 keys need Android 9 or later")
      generate(alias, kind)
    }

    AsyncFunction("getPublicKey") { alias: String ->
      checkAlias(alias, null)
      val ks = keyStore()
      val cert = ks.getCertificate(alias) ?: return@AsyncFunction null
      val entry = ks.getKey(alias, null) as? PrivateKey ?: return@AsyncFunction null
      publicInfo(cert.publicKey as ECPublicKey, entry)
    }

    AsyncFunction("deleteKey") { alias: String ->
      checkAlias(alias, null)
      val ks = keyStore()
      if (ks.containsAlias(alias)) ks.deleteEntry(alias)
      true
    }

    // Transport key only. An approval key fails here with "auth_required" by design.
    AsyncFunction("sign") { alias: String, dataB64: String ->
      checkAlias(alias, "transport")
      val key = privateKey(alias)
      try {
        val signature = Signature.getInstance("SHA256withECDSA")
        signature.initSign(key)
        signature.update(b64urlDecode(dataB64))
        derToRaw(signature.sign())
      } catch (e: UserNotAuthenticatedException) {
        throw KeyError("auth_required", "this key needs a biometric prompt")
      } catch (e: KeyPermanentlyInvalidatedException) {
        throw KeyError("key_invalidated", "the key was invalidated; pair again")
      }
    }

    AsyncFunction("signWithBiometric") { alias: String, dataB64: String, prompt: Map<String, String>, promise: Promise ->
      try {
        checkAlias(alias, "approval")
        if (Build.VERSION.SDK_INT < 30) throw KeyError("api_below_30", "Class 3 biometric signing needs Android 11 or later")
        biometricSign(alias, b64urlDecode(dataB64), prompt, promise)
      } catch (e: CodedException) {
        promise.reject(e)
      }
    }.runOnQueue(Queues.MAIN)

    // R-SCR-1: set or clear FLAG_SECURE on the activity window at runtime. Resolves only from the
    // next frame callback, so the traversal that applies the flag runs before JS renders the
    // surface that waited for it. With no activity there is no window: a set resolves (every new
    // MainActivity starts secure in onCreate), a clear is refused.
    AsyncFunction("setScreenSecure") { secure: Boolean, promise: Promise ->
      val activity = appContext.currentActivity
      if (activity == null) {
        if (secure) promise.resolve(true) else promise.reject(KeyError("no_activity", "no activity window"))
      } else {
        if (secure) {
          activity.window.setFlags(WindowManager.LayoutParams.FLAG_SECURE, WindowManager.LayoutParams.FLAG_SECURE)
        } else {
          activity.window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
        }
        Choreographer.getInstance().postFrameCallback { promise.resolve(secure) }
      }
    }.runOnQueue(Queues.MAIN)

    // R-SCR-1: Class 3 biometric for an on-device setting (no backend involved). Key generation
    // runs here, off the main thread; the prompt runs on main. Resolves true only after a real
    // Class 3 authentication unlocked the key and produced a signature. Cancel rejects with
    // biometric_cancelled, like signWithBiometric.
    AsyncFunction("confirmClass3") { prompt: Map<String, String>, promise: Promise ->
      try {
        if (Build.VERSION.SDK_INT < 30) throw KeyError("api_below_30", "Class 3 biometric signing needs Android 11 or later")
        if (biometricStrongStatus() != "available") throw KeyError("biometric_unavailable", "no Class 3 biometric is enrolled")
        if (!keyStore().containsAlias(SETTINGS_ALIAS)) generate(SETTINGS_ALIAS, "approval")
        val challenge = ByteArray(32).also { SecureRandom().nextBytes(it) }
        Handler(Looper.getMainLooper()).post { settingsPrompt(challenge, prompt, promise, retry = true) }
      } catch (e: CodedException) {
        promise.reject(e)
      } catch (e: Exception) {
        promise.reject(KeyError("biometric_error", e.javaClass.simpleName))
      }
    }
  }

  /** Main thread. A key invalidated by an enrolment change is replaced once, then asked again. */
  private fun settingsPrompt(challenge: ByteArray, prompt: Map<String, String>, promise: Promise, retry: Boolean) {
    try {
      biometricSign(SETTINGS_ALIAS, challenge, prompt, promise) { true }
    } catch (e: CodedException) {
      if (retry && e.code == "key_invalidated") {
        try {
          safeDelete(keyStore(), SETTINGS_ALIAS)
          generate(SETTINGS_ALIAS, "approval")
          settingsPrompt(challenge, prompt, promise, retry = false)
        } catch (inner: CodedException) {
          promise.reject(inner)
        } catch (inner: Exception) {
          promise.reject(KeyError("biometric_error", inner.javaClass.simpleName))
        }
      } else {
        promise.reject(e)
      }
    } catch (e: Exception) {
      promise.reject(KeyError("biometric_error", e.javaClass.simpleName))
    }
  }

  // ---------------------------------------------------------------- key generation

  @TargetApi(28)
  private fun generate(alias: String, kind: String): Map<String, Any?> {
    val ks = keyStore()
    if (ks.containsAlias(alias)) throw KeyError("key_exists", "a key with this alias already exists")
    if (kind == "approval") {
      if (Build.VERSION.SDK_INT < 30) throw KeyError("api_below_30", "Class 3 biometric keys need Android 11 or later")
      if (biometricStrongStatus() != "available") throw KeyError("biometric_unavailable", "no Class 3 biometric is enrolled")
    }
    val pub = try {
      if (hasStrongBox()) {
        try {
          generatePair(alias, kind, strongBox = true)
        } catch (e: StrongBoxUnavailableException) {
          generatePair(alias, kind, strongBox = false)
        }
      } else {
        generatePair(alias, kind, strongBox = false)
      }
    } catch (e: CodedException) {
      throw e
    } catch (e: Exception) {
      safeDelete(ks, alias)
      throw KeyError("keygen_failed", e.javaClass.simpleName)
    }
    val info = try {
      publicInfo(pub, privateKey(alias))
    } catch (e: Exception) {
      safeDelete(ks, alias)
      throw if (e is CodedException) e else KeyError("keygen_failed", e.javaClass.simpleName)
    }
    // N-1: allow-list, fail closed. Software, unknown or an unreadable KeyInfo are all refused.
    if (!KeySecurityLevel.isHardware(info["securityLevel"] as String)) {
      safeDelete(ks, alias)
      throw KeyError("insecure_hardware", "the keystore did not report a hardware key; refusing (SR-3)")
    }
    return info
  }

  @TargetApi(28)
  private fun generatePair(alias: String, kind: String, strongBox: Boolean): ECPublicKey {
    val builder = KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_SIGN)
      .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
      .setDigests(KeyProperties.DIGEST_SHA256)
      .setIsStrongBoxBacked(strongBox)
    if (kind == "approval") approvalAuth(builder)
    val generator = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore")
    generator.initialize(builder.build())
    return generator.generateKeyPair().public as ECPublicKey
  }

  @TargetApi(30)
  private fun approvalAuth(builder: KeyGenParameterSpec.Builder) {
    builder
      .setUserAuthenticationRequired(true)
      // timeout 0 = every use needs its own authentication (a CryptoObject-bound prompt).
      .setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG)
      .setInvalidatedByBiometricEnrollment(true)
  }

  // ---------------------------------------------------------------- biometric signing

  @TargetApi(30)
  private fun biometricSign(alias: String, data: ByteArray, prompt: Map<String, String>, promise: Promise, onSigned: (String) -> Any = { it }) {
    val signature = Signature.getInstance("SHA256withECDSA")
    try {
      signature.initSign(privateKey(alias))
    } catch (e: KeyPermanentlyInvalidatedException) {
      throw KeyError("key_invalidated", "biometric enrolment changed; pair again")
    }
    val ctx: Context = appContext.currentActivity ?: context
    val executor = ctx.mainExecutor
    val cancel = CancellationSignal()
    var settled = false
    val dialog = BiometricPrompt.Builder(ctx)
      .setTitle(prompt["title"] ?: "Confirm it's you")
      .setSubtitle(prompt["subtitle"] ?: "")
      .setDescription(prompt["description"] ?: "")
      .setConfirmationRequired(true)
      .setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_STRONG)
      .setNegativeButton(prompt["cancel"] ?: "Cancel", executor) { _, _ ->
        if (!settled) {
          settled = true
          promise.reject(KeyError("biometric_cancelled", "cancelled"))
        }
      }
      .build()
    dialog.authenticate(
      BiometricPrompt.CryptoObject(signature),
      cancel,
      executor,
      object : BiometricPrompt.AuthenticationCallback() {
        override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
          if (settled) return
          settled = true
          try {
            val sig = result.cryptoObject?.signature ?: throw KeyError("no_crypto_object", "the prompt returned no signature object")
            sig.update(data)
            promise.resolve(onSigned(derToRaw(sig.sign())))
          } catch (e: CodedException) {
            promise.reject(e)
          } catch (e: Exception) {
            promise.reject(KeyError("sign_failed", e.javaClass.simpleName))
          }
        }

        override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
          if (settled) return
          settled = true
          val code = when (errorCode) {
            BiometricPrompt.BIOMETRIC_ERROR_USER_CANCELED, BiometricPrompt.BIOMETRIC_ERROR_CANCELED -> "biometric_cancelled"
            BiometricPrompt.BIOMETRIC_ERROR_LOCKOUT, BiometricPrompt.BIOMETRIC_ERROR_LOCKOUT_PERMANENT -> "biometric_lockout"
            BiometricPrompt.BIOMETRIC_ERROR_NO_BIOMETRICS -> "biometric_unavailable"
            BiometricPrompt.BIOMETRIC_ERROR_TIMEOUT -> "biometric_timeout"
            else -> "biometric_error"
          }
          promise.reject(KeyError(code, "biometric error $errorCode"))
        }
        // onAuthenticationFailed = one unrecognised finger/face; the prompt stays open.
      }
    )
  }

  // ---------------------------------------------------------------- helpers

  private fun keyStore(): KeyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

  private fun privateKey(alias: String): PrivateKey =
    keyStore().getKey(alias, null) as? PrivateKey ?: throw KeyError("no_key", "no key for this alias")

  private fun safeDelete(ks: KeyStore, alias: String) {
    try {
      if (ks.containsAlias(alias)) ks.deleteEntry(alias)
    } catch (ignored: Exception) {
      // Nothing to clean up.
    }
  }

  private fun hasStrongBox(): Boolean =
    Build.VERSION.SDK_INT >= 28 && context.packageManager.hasSystemFeature(PackageManager.FEATURE_STRONGBOX_KEYSTORE)

  private fun biometricStrongStatus(): String {
    if (Build.VERSION.SDK_INT < 30) return "api_below_30"
    return canAuthenticateStrong()
  }

  @TargetApi(30)
  private fun canAuthenticateStrong(): String {
    val manager = context.getSystemService(BiometricManager::class.java) ?: return "no_service"
    return when (manager.canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_STRONG)) {
      BiometricManager.BIOMETRIC_SUCCESS -> "available"
      BiometricManager.BIOMETRIC_ERROR_NONE_ENROLLED -> "none_enrolled"
      BiometricManager.BIOMETRIC_ERROR_NO_HARDWARE -> "no_hardware"
      BiometricManager.BIOMETRIC_ERROR_HW_UNAVAILABLE -> "hw_unavailable"
      BiometricManager.BIOMETRIC_ERROR_SECURITY_UPDATE_REQUIRED -> "security_update_required"
      else -> "unknown"
    }
  }

  private fun publicInfo(pub: ECPublicKey, key: PrivateKey): Map<String, Any?> {
    val level = securityLevel(key)
    return mapOf(
      "x" to b64url(fixed32(pub.w.affineX)),
      "y" to b64url(fixed32(pub.w.affineY)),
      "securityLevel" to level
    )
  }

  /** The level string; "unknown" (which generate() refuses) when KeyInfo can't be read. */
  @Suppress("DEPRECATION")
  private fun securityLevel(key: PrivateKey): String {
    val info = try {
      KeyFactory.getInstance(key.algorithm, "AndroidKeyStore").getKeySpec(key, KeyInfo::class.java)
    } catch (e: Exception) {
      return KeySecurityLevel.UNKNOWN
    }
    return if (Build.VERSION.SDK_INT >= 31) {
      KeySecurityLevel.name(Build.VERSION.SDK_INT, levelOf(info), null)
    } else {
      KeySecurityLevel.name(Build.VERSION.SDK_INT, null, try { info.isInsideSecureHardware } catch (e: Exception) { null })
    }
  }

  @TargetApi(31)
  private fun levelOf(info: KeyInfo): Int? = try { info.securityLevel } catch (e: Exception) { null }

  private fun checkAlias(alias: String, kind: String?) {
    val m = ALIAS.matchEntire(alias) ?: throw KeyError("bad_alias", "alias must match hq.(t|a).<id>")
    val aliasKind = if (m.groupValues[1] == "t") "transport" else "approval"
    if (kind != null && kind != aliasKind) throw KeyError("bad_kind", "alias kind does not match ($kind)")
  }

  companion object {
    private val ALIAS = Regex("^hq\\.([ta])\\.[A-Za-z0-9_-]{1,64}$")

    /** R-SCR-1 device-level approval key. Outside ALIAS, so no JS call can sign with or delete it. */
    private const val SETTINGS_ALIAS = "hq.s.app"

    fun b64url(bytes: ByteArray): String =
      Base64.encodeToString(bytes, Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP)

    fun b64urlDecode(text: String): ByteArray {
      if (text.length > 8192 || !Regex("^[A-Za-z0-9_-]*$").matches(text)) throw KeyError("bad_data", "data must be base64url")
      return Base64.decode(text, Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP)
    }

    /** Unsigned big-endian, exactly 32 bytes (P-256 coordinates and signature halves). */
    fun fixed32(value: BigInteger): ByteArray {
      val raw = value.toByteArray()
      val out = ByteArray(32)
      val start = if (raw.size > 32) raw.size - 32 else 0
      val len = raw.size - start
      if (len > 32) throw KeyError("bad_integer", "integer longer than 32 bytes")
      System.arraycopy(raw, start, out, 32 - len, len)
      return out
    }

    /** DER SEQUENCE { INTEGER r, INTEGER s } -> base64url(r || s), 64 bytes (JWS ES256). */
    fun derToRaw(der: ByteArray): String {
      var i = 0
      fun next(): Int = der[i++].toInt() and 0xff
      fun length(): Int {
        val first = next()
        if (first < 0x80) return first
        var n = 0
        repeat(first and 0x7f) { n = (n shl 8) or next() }
        return n
      }
      if (next() != 0x30) throw KeyError("bad_signature", "not a DER sequence")
      length()
      fun integer(): BigInteger {
        if (next() != 0x02) throw KeyError("bad_signature", "not a DER integer")
        val len = length()
        val bytes = der.copyOfRange(i, i + len)
        i += len
        return BigInteger(1, bytes)
      }
      val r = integer()
      val s = integer()
      return b64url(fixed32(r) + fixed32(s))
    }
  }
}

class KeyError(code: String, message: String) : CodedException(code, message, null)
