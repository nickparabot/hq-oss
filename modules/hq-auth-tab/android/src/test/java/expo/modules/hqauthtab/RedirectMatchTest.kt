package expo.modules.hqauthtab

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class RedirectMatchTest {
  private val host = "hq.ourco.example"
  private val path = "/app/auth/callback"

  @Test
  fun acceptsOnlyTheExactCallback() {
    assertTrue(RedirectMatch.isCallback("https", host, -1, null, path, host, path))
    assertFalse(RedirectMatch.isCallback("http", host, -1, null, path, host, path))
    assertFalse(RedirectMatch.isCallback("https", "evil.example", -1, null, path, host, path))
    assertFalse(RedirectMatch.isCallback("https", host, 443, null, path, host, path))
    assertFalse(RedirectMatch.isCallback("https", host, -1, "u:p", path, host, path))
    assertFalse(RedirectMatch.isCallback("https", host, -1, null, "/app/e/x/y", host, path))
    assertFalse(RedirectMatch.isCallback("https", host, -1, null, "/app/auth/callback/", host, path))
  }

  @Test
  fun hostAndPathRules() {
    assertTrue(RedirectMatch.validHost(host))
    assertFalse(RedirectMatch.validHost("HQ.ourco.example"))
    assertFalse(RedirectMatch.validHost("localhost"))
    assertFalse(RedirectMatch.validHost(null))
    assertTrue(RedirectMatch.validPath(path))
    assertFalse(RedirectMatch.validPath("/app/auth/"))
    assertTrue(RedirectMatch.validAuthorizeUrl("https", "visa.ourco.example"))
    assertFalse(RedirectMatch.validAuthorizeUrl("http", "visa.ourco.example"))
    assertFalse(RedirectMatch.validAuthorizeUrl("hq-dev", "visa.ourco.example"))
  }
}
