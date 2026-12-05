package expo.modules.hqauthtab

/**
 * Pure checks for the Visa sign-in redirect (no Android types, so it runs as a JVM unit test).
 *
 * The redirect is `https://<linkHost>/app/auth/callback?code=…&state=…&iss=…` (spec AC-86). The
 * native side only decides whether a URL is OUR callback, so the module can hand it to JS. JS
 * (src/visa/authorize.ts) does the real validation: exactly-once parameters, state, iss.
 */
object RedirectMatch {
  private val HOST = Regex("^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,63}$")

  fun validHost(host: String?): Boolean = host != null && HOST.matches(host)

  fun validPath(path: String?): Boolean = path != null && path == "/app/auth/callback"

  /** The authorize URL must be https on a real host (the Visa issuer); never http, never a scheme. */
  fun validAuthorizeUrl(scheme: String?, host: String?): Boolean = scheme == "https" && validHost(host)

  /**
   * True when a VIEW intent's data is exactly our callback: https, the expected host, no port, no
   * user info, the exact path. Used in Custom Tab mode, where the App Link delivers the redirect.
   */
  fun isCallback(scheme: String?, host: String?, port: Int, userInfo: String?, path: String?, expectedHost: String, expectedPath: String): Boolean =
    scheme == "https" && host == expectedHost && port == -1 && userInfo == null && path == expectedPath
}
