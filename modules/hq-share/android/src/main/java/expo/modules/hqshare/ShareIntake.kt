package expo.modules.hqshare

import android.content.ContentResolver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.media.ExifInterface
import android.net.Uri
import android.os.Build
import android.os.Process
import android.provider.OpenableColumns
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.security.SecureRandom

/**
 * PRD AC-37 / D-6: what the share target accepts, and the only thing it does with it: stage ONE
 * pending draft in the app's cache for the JS side to pick up. It never sends, pairs, answers a
 * decision or opens a URL. Nothing from the caller's intent is forwarded to MainActivity.
 *
 * Accepted: ACTION_SEND (never SEND_MULTIPLE, VIEW or anything else) with
 *  - EXTRA_TEXT: plain text or a URL, at most MAX_TEXT_CHARS (longer text is cut, and says so);
 *  - EXTRA_STREAM: one content:// URI from ANOTHER app (file:// and our own providers are
 *    refused, also behind a `<userId>@` prefix and by provider uid: a share must never make us
 *    read our own private files; ShareSource.foreign), copied up to MAX_FILE_BYTES into
 *    cache/share-inbox/<random>. The caller's display name is only kept as a label (never used as
 *    a path). An image too large to decode safely is downsampled here first (ShareImage, N-2).
 * The declared type must be text, image or application (Kotlin nests block comments, so no slash-star here). The real type check (magic bytes)
 * and the per-kind caps run in JS before anything is uploaded (src/attachments).
 */
object ShareIntake {
  const val MAX_TEXT_CHARS = 8000
  const val MAX_SUBJECT_CHARS = 200
  const val MAX_NAME_CHARS = 120
  /** The largest kind HQ takes (PDFs, 50 MiB); the JS side applies the smaller per-kind caps. */
  const val MAX_FILE_BYTES = 50L * 1024 * 1024
  const val INBOX = "share-inbox"
  const val PENDING = "pending.json"
  private val TYPES = listOf("text/", "image/", "application/")

  fun inbox(context: Context): File = File(context.cacheDir, INBOX)

  fun typeAllowed(type: String?): Boolean {
    val t = type?.lowercase()?.substringBefore(';')?.trim() ?: return false
    return TYPES.any { t.startsWith(it) } && t.length <= 128
  }

  /** Control, line-separator and bidi-override characters out. */
  fun plain(raw: String): String =
    raw.filter { !it.isISOControl() && it != '\u2028' && it != '\u2029' && it !in '\u202a'..'\u202e' && it !in '\u2066'..'\u2069' }

  fun cleanName(raw: String?): String {
    val base = plain((raw ?: "").substringAfterLast('/').substringAfterLast('\\')).trim().trimStart('.')
    return if (base.isEmpty()) "shared" else base.take(MAX_NAME_CHARS)
  }

  /** True for a content:// URI that is not served by this app's own providers (B-1). */
  fun foreignContentUri(context: Context, uri: Uri): Boolean {
    // Uri.getScheme() keeps the caller's case; Android matches content:// case-sensitively too.
    if (uri.scheme != ContentResolver.SCHEME_CONTENT) return false
    val pm = context.packageManager
    return ShareSource.foreign(uri.scheme, uri.authority, context.packageName, Process.myUid()) { name ->
      providerUid(pm, name)
    }
  }

  private fun providerUid(pm: PackageManager, authority: String): Int? = try {
    val info = if (Build.VERSION.SDK_INT >= 33) {
      pm.resolveContentProvider(authority, PackageManager.ComponentInfoFlags.of(0))
    } else {
      @Suppress("DEPRECATION")
      pm.resolveContentProvider(authority, 0)
    }
    info?.applicationInfo?.uid
  } catch (e: RuntimeException) {
    null
  }

  /** Validate and stage the share. Returns the pending record (also on disk), never throws. */
  fun accept(context: Context, intent: Intent?): JSONObject {
    val record = try {
      stage(context, intent)
    } catch (e: Exception) {
      error("unreadable", null)
    }
    record.put("v", 1).put("at", System.currentTimeMillis())
    writePending(context, record)
    return record
  }

  private fun error(code: String, name: String?): JSONObject =
    JSONObject().put("kind", "error").put("error", code).apply { if (name != null) put("name", name) }

  private fun stage(context: Context, intent: Intent?): JSONObject {
    if (intent == null || intent.action != Intent.ACTION_SEND) return error("unsupported", null)
    if (!typeAllowed(intent.type)) return error("type", null)

    val stream: Uri? = if (Build.VERSION.SDK_INT >= 33) {
      intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
    } else {
      @Suppress("DEPRECATION")
      intent.getParcelableExtra(Intent.EXTRA_STREAM) as? Uri
    }
    if (stream != null) return stageFile(context, stream, intent.type)

    val text = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()?.replace("\u0000", "") ?: ""
    if (text.isBlank()) return error("empty", null)
    val subject = intent.getCharSequenceExtra(Intent.EXTRA_SUBJECT)?.toString()?.let { plain(it).trim().take(MAX_SUBJECT_CHARS) } ?: ""
    return JSONObject()
      .put("kind", "text")
      .put("text", text.take(MAX_TEXT_CHARS))
      .put("truncated", text.length > MAX_TEXT_CHARS)
      .put("subject", subject)
  }

  private fun stageFile(context: Context, uri: Uri, declared: String?): JSONObject {
    if (!foreignContentUri(context, uri)) return error("source", null)
    val resolver = context.contentResolver
    var name: String? = null
    var size = -1L
    resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { c ->
      if (c.moveToFirst()) {
        val ni = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
        val si = c.getColumnIndex(OpenableColumns.SIZE)
        if (ni >= 0 && !c.isNull(ni)) name = c.getString(ni)
        if (si >= 0 && !c.isNull(si)) size = c.getLong(si)
      }
    }
    val label = cleanName(name)
    if (size > MAX_FILE_BYTES) return error("too_large", label).put("size", size)
    val type = (resolver.getType(uri) ?: declared)?.lowercase()?.substringBefore(';')?.trim() ?: ""
    if (!typeAllowed(type)) return error("type", label)

    val dir = inbox(context)
    if (!dir.isDirectory && !dir.mkdirs()) return error("unreadable", label)
    var out = randomFile(dir)
    var copied = 0L
    try {
      val input = resolver.openInputStream(uri) ?: return error("unreadable", label)
      input.use { ins ->
        out.outputStream().use { os ->
          val buf = ByteArray(64 * 1024)
          while (true) {
            val n = ins.read(buf)
            if (n < 0) break
            copied += n
            if (copied > MAX_FILE_BYTES) {
              os.close()
              out.delete()
              return error("too_large", label)
            }
            os.write(buf, 0, n)
          }
        }
      }
    } catch (e: IOException) {
      out.delete()
      return error("unreadable", label)
    } catch (e: SecurityException) {
      out.delete()
      return error("unreadable", label)
    }
    if (copied == 0L) {
      out.delete()
      return error("empty", label)
    }
    var mime = type
    if (type.startsWith("image/")) {
      val bounded = boundImage(dir, out) ?: return error("too_large", label)
      if (bounded != out) {
        out = bounded
        copied = out.length()
        mime = "image/jpeg"
      }
    }
    return JSONObject()
      .put("kind", "file")
      // Only the random leaf name: JS rebuilds the path inside its own cache directory.
      .put("file", out.name)
      .put("name", label)
      .put("mime", mime)
      .put("size", copied)
  }

  /** <random 32 hex>.bin: the only leaf name the JS side accepts (src/platform/share-intake.ts). */
  private fun randomFile(dir: File): File {
    val bytes = ByteArray(16).also { SecureRandom().nextBytes(it) }
    return File(dir, bytes.joinToString("") { "%02x".format(it) } + ".bin")
  }

  /**
   * Security A5 N-2: read the bounds only, and if the image is too large to decode safely,
   * decode it with inSampleSize (ShareImage.sampleSize), apply the EXIF orientation and re-encode
   * it as JPEG (which also drops the rest of the EXIF, location included, as AC-35 does).
   * Returns the file to keep: `file` itself when it is small enough or not decodable here (the JS
   * type check decides), a new file when downsampled, or null when even the downsampled decode
   * fails (both files are deleted then).
   */
  private fun boundImage(dir: File, file: File): File? {
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeFile(file.path, bounds)
    val sample = ShareImage.sampleSize(bounds.outWidth, bounds.outHeight)
    if (sample <= 1) return file
    val out = randomFile(dir)
    var bitmap: Bitmap? = null
    try {
      val opts = BitmapFactory.Options().apply { inSampleSize = sample }
      bitmap = BitmapFactory.decodeFile(file.path, opts) ?: run {
        file.delete()
        return null
      }
      val upright = oriented(bitmap, file)
      bitmap = upright
      val ok = out.outputStream().use { upright.compress(Bitmap.CompressFormat.JPEG, 90, it) }
      file.delete()
      if (!ok || out.length() == 0L) {
        out.delete()
        return null
      }
      return out
    } catch (e: OutOfMemoryError) {
      file.delete()
      out.delete()
      return null
    } catch (e: IOException) {
      file.delete()
      out.delete()
      return null
    } finally {
      bitmap?.recycle()
    }
  }

  /** The EXIF orientation applied to the pixels (the re-encoded JPEG carries no EXIF). */
  private fun oriented(bitmap: Bitmap, source: File): Bitmap {
    val orientation = try {
      ExifInterface(source.path).getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL)
    } catch (e: IOException) {
      ExifInterface.ORIENTATION_NORMAL
    }
    val m = Matrix()
    when (orientation) {
      ExifInterface.ORIENTATION_FLIP_HORIZONTAL -> m.postScale(-1f, 1f)
      ExifInterface.ORIENTATION_ROTATE_180 -> m.postRotate(180f)
      ExifInterface.ORIENTATION_FLIP_VERTICAL -> m.postScale(1f, -1f)
      ExifInterface.ORIENTATION_TRANSPOSE -> { m.postRotate(90f); m.postScale(-1f, 1f) }
      ExifInterface.ORIENTATION_ROTATE_90 -> m.postRotate(90f)
      ExifInterface.ORIENTATION_TRANSVERSE -> { m.postRotate(-90f); m.postScale(-1f, 1f) }
      ExifInterface.ORIENTATION_ROTATE_270 -> m.postRotate(-90f)
      else -> return bitmap
    }
    val turned = Bitmap.createBitmap(bitmap, 0, 0, bitmap.width, bitmap.height, m, true)
    if (turned !== bitmap) bitmap.recycle()
    return turned
  }

  /** One pending share at a time: a new one replaces (and deletes) the old. */
  @Synchronized
  fun writePending(context: Context, record: JSONObject) {
    val dir = inbox(context)
    dir.mkdirs()
    val keep = record.optString("file").takeIf { it.isNotEmpty() }
    dir.listFiles()?.forEach { f -> if (f.name != keep && f.name != PENDING) f.delete() }
    File(dir, PENDING).writeText(record.toString())
  }

  /** Read and remove the pending record. The staged file stays: JS owns it from here. */
  @Synchronized
  fun takePending(context: Context): String? {
    val f = File(inbox(context), PENDING)
    if (!f.isFile) return null
    return try {
      if (f.length() > 64 * 1024) null else f.readText()
    } finally {
      f.delete()
    }
  }

  @Synchronized
  fun discardAll(context: Context) {
    inbox(context).listFiles()?.forEach { it.delete() }
  }
}
