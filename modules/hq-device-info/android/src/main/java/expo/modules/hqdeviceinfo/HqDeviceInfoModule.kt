package expo.modules.hqdeviceinfo

import android.content.Context
import android.content.pm.PackageManager
import android.hardware.biometrics.BiometricManager
import android.os.Build
import android.os.SystemClock
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyInfo
import android.security.keystore.KeyProperties
import android.security.keystore.StrongBoxUnavailableException
import android.annotation.TargetApi
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.Signature
import java.security.spec.ECGenParameterSpec

/**
 * A1 device-security readout (BRIEF rule 11, feasibility §9b A1/A2).
 *
 * getSecurityInfo(): BiometricManager.canAuthenticate(BIOMETRIC_STRONG) (Class 3) and
 * PackageManager.FEATURE_STRONGBOX_KEYSTORE, plus the device model and API level.
 *
 * probeHardwareKey(): generates a throwaway P-256 signing key with setIsStrongBoxBacked(true),
 * reads its KeyInfo security level, times 5 SHA256withECDSA signatures (SA-4 asks S0 to
 * measure StrongBox signing latency), then deletes the key. No key survives the call and
 * nothing it signs leaves the device.
 */
class HqDeviceInfoModule : Module() {
  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  override fun definition() = ModuleDefinition {
    Name("HqDeviceInfo")

    Function("getSecurityInfo") {
      val pm = context.packageManager
      mapOf(
        "platform" to "android",
        "implemented" to true,
        "sdkInt" to Build.VERSION.SDK_INT,
        "release" to Build.VERSION.RELEASE,
        "manufacturer" to Build.MANUFACTURER,
        "model" to Build.MODEL,
        "biometricStrong" to biometricStrongStatus(),
        "strongBoxFeature" to (Build.VERSION.SDK_INT >= 28 && pm.hasSystemFeature(PackageManager.FEATURE_STRONGBOX_KEYSTORE))
      )
    }

    AsyncFunction("probeHardwareKey") {
      if (Build.VERSION.SDK_INT >= 28) probeStrongBoxKey() else mapOf("ok" to false, "error" to "api_below_28")
    }
  }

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

  @TargetApi(28)
  private fun probeStrongBoxKey(): Map<String, Any?> {
    val alias = "hq-a1-strongbox-probe"
    val keyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    try {
      val spec = KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_SIGN)
        .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
        .setDigests(KeyProperties.DIGEST_SHA256)
        .setIsStrongBoxBacked(true)
        .build()
      val generator = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore")
      val genStart = SystemClock.elapsedRealtimeNanos()
      generator.initialize(spec)
      val pair = generator.generateKeyPair()
      val generateMs = (SystemClock.elapsedRealtimeNanos() - genStart) / 1_000_000.0

      val info = KeyFactory.getInstance(pair.private.algorithm, "AndroidKeyStore")
        .getKeySpec(pair.private, KeyInfo::class.java)
      val level = securityLevel(info)

      val payload = ByteArray(128) { it.toByte() }
      val signMs = (1..5).map {
        val start = SystemClock.elapsedRealtimeNanos()
        val signature = Signature.getInstance("SHA256withECDSA")
        signature.initSign(pair.private)
        signature.update(payload)
        signature.sign()
        (SystemClock.elapsedRealtimeNanos() - start) / 1_000_000.0
      }.sorted()

      return mapOf(
        "ok" to true,
        "securityLevel" to level,
        "generateMs" to generateMs,
        "signMsMedian" to signMs[2],
        "signMsMax" to signMs[4]
      )
    } catch (e: StrongBoxUnavailableException) {
      return mapOf("ok" to false, "error" to "strongbox_unavailable")
    } catch (e: Exception) {
      return mapOf("ok" to false, "error" to e.javaClass.simpleName)
    } finally {
      try {
        keyStore.deleteEntry(alias)
      } catch (ignored: Exception) {
        // Nothing to delete if generation failed.
      }
    }
  }

  @Suppress("DEPRECATION")
  private fun securityLevel(info: KeyInfo): String {
    if (Build.VERSION.SDK_INT >= 31) {
      return when (info.securityLevel) {
        KeyProperties.SECURITY_LEVEL_STRONGBOX -> "strongbox"
        KeyProperties.SECURITY_LEVEL_TRUSTED_ENVIRONMENT -> "tee"
        KeyProperties.SECURITY_LEVEL_SOFTWARE -> "software"
        else -> "unknown"
      }
    }
    return if (info.isInsideSecureHardware) "secure_hardware" else "software"
  }
}
