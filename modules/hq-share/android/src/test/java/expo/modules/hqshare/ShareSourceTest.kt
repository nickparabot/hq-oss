package expo.modules.hqshare

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Security A5 review B-1: the share target must never read our own providers. Android resolves
 * `content://0@<pkg>.FileSystemFileProvider/...` to our own provider (ContextImpl keeps only what
 * follows the last '@'), so the '@' prefix must not hide an own authority. Work-profile shares
 * from other apps legitimately arrive as `10@<authority>` and stay accepted.
 */
class ShareSourceTest {
  private val pkg = "com.example.hq"
  private val myUid = 10_123
  private val foreignUid = 10_456

  /** Stand-in for PackageManager.resolveContentProvider(...).applicationInfo.uid. */
  private val uids = mapOf(
    "$pkg.FileSystemFileProvider" to myUid,
    "$pkg.ImagePickerFileProvider" to myUid,
    "com.google.android.apps.photos.contentprovider" to foreignUid,
    "com.android.providers.media.documents" to foreignUid,
    // An own provider that does not carry our package name (a library's fixed authority).
    "expo.modules.somelibrary.provider" to myUid
  )

  private fun foreign(scheme: String?, authority: String?) =
    ShareSource.foreign(scheme, authority, pkg, myUid) { uids[it] }

  @Test
  fun userIdPrefixDoesNotHideOwnProviders() {
    assertFalse(foreign("content", "0@$pkg.FileSystemFileProvider"))
    assertFalse(foreign("content", "0@$pkg.ImagePickerFileProvider"))
    assertFalse(foreign("content", "10@$pkg.FileSystemFileProvider"))
    assertFalse(foreign("content", "1@2@$pkg.FileSystemFileProvider"))
    assertFalse(foreign("content", "0@$pkg"))
  }

  @Test
  fun plainOwnAuthoritiesAreRefused() {
    assertFalse(foreign("content", pkg))
    assertFalse(foreign("content", "$pkg.FileSystemFileProvider"))
    assertFalse(foreign("content", "$pkg.ImagePickerFileProvider"))
    // Case does not get round the name check.
    assertFalse(foreign("content", "COM.EXAMPLE.HQ.FileSystemFileProvider"))
  }

  @Test
  fun ownUidIsRefusedWhateverTheName() {
    assertFalse(foreign("content", "expo.modules.somelibrary.provider"))
    assertFalse(foreign("content", "0@expo.modules.somelibrary.provider"))
    // Any own authority in a multi-authority list.
    assertFalse(foreign("content", "com.android.providers.media.documents;0@$pkg.FileSystemFileProvider"))
  }

  @Test
  fun foreignAuthoritiesAreAccepted() {
    assertTrue(foreign("content", "com.google.android.apps.photos.contentprovider"))
    assertTrue(foreign("content", "com.android.providers.media.documents"))
    // A provider we can't resolve is not ours (ours always resolve); the read itself fails later.
    assertTrue(foreign("content", "org.example.unknown"))
    // Our package name as a prefix of someone else's is not ours.
    assertTrue(foreign("content", "${pkg}x.provider"))
  }

  @Test
  fun workProfileSharesAreAccepted() {
    assertTrue(foreign("content", "10@com.google.android.apps.photos.contentprovider"))
    assertTrue(foreign("content", "10@com.android.providers.media.documents"))
  }

  @Test
  fun nonContentAndMalformedAreRefused() {
    assertFalse(foreign("file", null))
    assertFalse(foreign("file", "com.android.providers.media.documents"))
    assertFalse(foreign("CONTENT", "com.android.providers.media.documents"))
    assertFalse(foreign("content", null))
    assertFalse(foreign("content", ""))
    assertFalse(foreign("content", "0@"))
    assertFalse(foreign("content", "com.android.providers.media.documents;"))
  }

  @Test
  fun sampleSizeKeepsTheDecodeBounded() {
    // Fits already: no downsample.
    assertTrue(ShareImage.sampleSize(2048, 1536) == 1)
    assertTrue(ShareImage.sampleSize(4000, 3000) == 1)
    assertTrue(ShareImage.sampleSize(4096, 4096) == 1)
    // Halve until the long edge is at most 4096 and the pixel count at most 4096 x 4096.
    assertTrue(ShareImage.sampleSize(4097, 100) == 2)
    assertTrue(ShareImage.sampleSize(8000, 6000) == 2)
    assertTrue(ShareImage.sampleSize(30000, 30000) == 8)
    assertTrue(ShareImage.sampleSize(100_000, 100_000) == 32)
    // A very long strip still gets bounded on its long edge.
    assertTrue(ShareImage.sampleSize(65_000, 10) == 16)
    for ((w, h) in listOf(8000 to 6000, 30000 to 30000, 100_000 to 100_000, 65_000 to 10, 5000 to 5000, 46_000 to 46_000)) {
      val s = ShareImage.sampleSize(w, h)
      assertTrue("power of two for ${w}x$h", s > 0 && (s and (s - 1)) == 0)
      assertTrue("long edge for ${w}x$h", maxOf(w, h) / s <= ShareImage.MAX_DECODE_EDGE)
      assertTrue("pixels for ${w}x$h", (w / s).toLong() * (h / s) <= ShareImage.MAX_DECODE_PIXELS)
    }
    // Unreadable bounds: no sample (the caller does not decode at all).
    assertTrue(ShareImage.sampleSize(-1, -1) == 0)
    assertTrue(ShareImage.sampleSize(0, 100) == 0)
  }
}
