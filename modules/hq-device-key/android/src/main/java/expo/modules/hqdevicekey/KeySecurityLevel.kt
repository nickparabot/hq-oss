package expo.modules.hqdevicekey

import android.security.keystore.KeyProperties

/**
 * Maps Keystore KeyInfo to the level string the JS side sees, and decides which levels count as
 * hardware (SR-3, Security A2 review N-1).
 *
 * The rule is an allow-list: only StrongBox, the TEE, pre-API-31 "inside secure hardware", and
 * SECURITY_LEVEL_UNKNOWN_SECURE (secure hardware of an unreported kind) are accepted. Software,
 * SECURITY_LEVEL_UNKNOWN, any other value, and a KeyInfo read that failed (null inputs) are all
 * refused. Pure Kotlin with no Android runtime calls, so it is covered by a JVM unit test
 * (src/test/.../KeySecurityLevelTest.kt, `:hq-device-key:testDebugUnitTest`, see docs/CI.md).
 */
object KeySecurityLevel {
  const val STRONGBOX = "strongbox"
  const val TEE = "tee"
  const val SECURE_HARDWARE = "secure_hardware"
  const val UNKNOWN_SECURE = "unknown_secure"
  const val SOFTWARE = "software"
  const val UNKNOWN = "unknown"

  /** Keep in sync with HARDWARE_LEVELS in src/pairing/key-api.ts. */
  val HARDWARE: Set<String> = setOf(STRONGBOX, TEE, SECURE_HARDWARE, UNKNOWN_SECURE)

  /**
   * @param sdkInt Build.VERSION.SDK_INT
   * @param securityLevel KeyInfo.getSecurityLevel() (API 31+), or null when it could not be read
   * @param insideSecureHardware KeyInfo.isInsideSecureHardware() (API < 31), or null when it could not be read
   */
  fun name(sdkInt: Int, securityLevel: Int?, insideSecureHardware: Boolean?): String =
    if (sdkInt >= 31) {
      when (securityLevel) {
        KeyProperties.SECURITY_LEVEL_STRONGBOX -> STRONGBOX
        KeyProperties.SECURITY_LEVEL_TRUSTED_ENVIRONMENT -> TEE
        KeyProperties.SECURITY_LEVEL_UNKNOWN_SECURE -> UNKNOWN_SECURE
        KeyProperties.SECURITY_LEVEL_SOFTWARE -> SOFTWARE
        else -> UNKNOWN
      }
    } else {
      when (insideSecureHardware) {
        true -> SECURE_HARDWARE
        false -> SOFTWARE
        null -> UNKNOWN
      }
    }

  fun isHardware(level: String): Boolean = level in HARDWARE
}
