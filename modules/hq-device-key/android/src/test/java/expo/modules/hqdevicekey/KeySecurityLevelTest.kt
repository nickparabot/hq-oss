package expo.modules.hqdevicekey

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Security A2 review N-1: the software-key refusal must fail closed. Only strongbox, tee,
 * secure_hardware and unknown_secure are hardware; anything else, including a KeyInfo read that
 * threw (null), is refused.
 *
 * Literal ints pin the platform constants (KeyProperties.SECURITY_LEVEL_*, android-37 android.jar:
 * SOFTWARE 0, TEE 1, STRONGBOX 2, UNKNOWN_SECURE -1, UNKNOWN -2), so a renumbering in a future SDK
 * would show up here.
 */
class KeySecurityLevelTest {
  @Test
  fun api31MapsEveryKnownLevel() {
    assertEquals("strongbox", KeySecurityLevel.name(31, 2, null))
    assertEquals("tee", KeySecurityLevel.name(31, 1, null))
    assertEquals("software", KeySecurityLevel.name(31, 0, null))
    assertEquals("unknown_secure", KeySecurityLevel.name(34, -1, null))
    assertEquals("unknown", KeySecurityLevel.name(34, -2, null))
    assertEquals("unknown", KeySecurityLevel.name(36, 99, null))
    // KeyInfo could not be read.
    assertEquals("unknown", KeySecurityLevel.name(36, null, null))
    // On API 31+ only securityLevel counts, never the deprecated boolean.
    assertEquals("unknown", KeySecurityLevel.name(31, null, true))
  }

  @Test
  fun preApi31UsesInsideSecureHardware() {
    assertEquals("secure_hardware", KeySecurityLevel.name(28, null, true))
    assertEquals("software", KeySecurityLevel.name(30, null, false))
    assertEquals("unknown", KeySecurityLevel.name(30, null, null))
  }

  @Test
  fun onlyHardwareLevelsAreAccepted() {
    for (level in listOf("strongbox", "tee", "secure_hardware", "unknown_secure")) {
      assertTrue(level, KeySecurityLevel.isHardware(level))
    }
    for (level in listOf("software", "unknown", "", "STRONGBOX", "tee ")) {
      assertFalse(level, KeySecurityLevel.isHardware(level))
    }
  }

  @Test
  fun everyMappedValueIsDecidedByTheAllowList() {
    // An exception path or an unknown level can never come out as accepted.
    for (sdk in listOf(28, 30, 31, 36)) {
      for (level in listOf(null, -3, -2, -1, 0, 1, 2, 3)) {
        for (inside in listOf(null, true, false)) {
          val name = KeySecurityLevel.name(sdk, level, inside)
          val expectHardware = if (sdk >= 31) level == 1 || level == 2 || level == -1 else inside == true
          assertEquals("sdk=$sdk level=$level inside=$inside -> $name", expectHardware, KeySecurityLevel.isHardware(name))
        }
      }
    }
  }
}
