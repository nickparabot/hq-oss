package expo.modules.hqshare

/**
 * Pure decisions for the share target (no Android types, so they run as JVM unit tests:
 * src/test/.../ShareSourceTest.kt).
 */
object ShareSource {
  /**
   * May the share target read a stream with this scheme and authority? Only content:// from
   * ANOTHER app; never file:// and never one of our own providers (PRD AC-37, D-6/SR-20).
   *
   * Security A5 B-1: Android resolves `content://0@<pkg>.FileSystemFileProvider/...` to our own
   * provider (ContextImpl keeps what follows the last '@' and ContentProvider accepts our own user
   * id), so each authority is judged on that part. A leading `<userId>@` is not refused as such:
   * work-profile shares from other apps legitimately arrive as `10@<authority>`.
   *
   * Two independent checks, both must say "not ours":
   *  - the name: not our package and not `<package>.` anything (case-insensitive);
   *  - the owner: `providerUid(name)` (PackageManager.resolveContentProvider) is not `myUid`. A
   *    provider that does not resolve is not ours (ours always resolve); the read then fails.
   * Anything malformed (empty authority, empty part, empty name after '@') is refused.
   */
  fun foreign(scheme: String?, authority: String?, ownPackage: String, myUid: Int, providerUid: (String) -> Int?): Boolean {
    if (scheme != "content") return false
    if (authority.isNullOrEmpty()) return false
    val own = ownPackage.lowercase()
    return authority.split(';').all { part ->
      val name = part.substringAfterLast('@')
      if (name.isEmpty()) return@all false
      val lower = name.lowercase()
      if (lower == own || lower.startsWith("$own.")) return@all false
      providerUid(name) != myUid
    }
  }
}

/**
 * Security A5 N-2: a huge shared image must not be decoded at full size (a 30000 x 30000 image is
 * 3.6 GB as ARGB). The share target reads the bounds first and, when needed, decodes with a
 * power-of-two inSampleSize so the bitmap stays within MAX_DECODE_EDGE and MAX_DECODE_PIXELS
 * (64 MiB as ARGB). The JS side then does the AC-35 resize to 2048 on that smaller copy.
 */
object ShareImage {
  const val MAX_DECODE_EDGE = 4096
  const val MAX_DECODE_PIXELS = 4096L * 4096

  /** 1 = small enough as it is; 0 = bounds unreadable (do not decode); else a power of two. */
  fun sampleSize(width: Int, height: Int): Int {
    if (width <= 0 || height <= 0) return 0
    var s = 1
    while (maxOf(width, height) / s > MAX_DECODE_EDGE || (width / s).toLong() * (height / s) > MAX_DECODE_PIXELS) s *= 2
    return s
  }
}
