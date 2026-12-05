package expo.modules.hqmedia

import android.content.ClipData
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.pdf.PdfRenderer
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.ParcelFileDescriptor
import android.provider.MediaStore
import androidx.core.content.FileProvider
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.Callable
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicInteger

/**
 * D3 agent media (PRD F11; Security SR-MC-4, SR-MC-7).
 *
 * renderPdfPage: the platform PdfRenderer only (no JavaScript, no forms, no link actions), one page
 * to a PNG bitmap, off the UI thread with a 10 s timeout. It reads only the temporary plaintext copy
 * under cacheDirectory/hq-view (SR-MC-5), never the encrypted cache. PdfRenderer.render can't be
 * interrupted, so a timed-out render is ABANDONED with its executor and later renders get a fresh
 * one (Anton D3 N-3): one stuck page never stalls the next. At most MAX_STUCK abandoned renders may
 * still be running; past that the module refuses (the app shows the PDF as a file card) instead of
 * piling up threads and bitmaps.
 *
 * share: ACTION_SEND with a content:// URI from HQ's own FileProvider, HqShareFileProvider
 * (`<applicationId>.hqshare`, not exported, grantUriPermissions), whose paths are ONLY
 * cacheDirectory/hq-share/ (res/xml/hq_share_paths.xml; Anton D3 N-4), and a temporary read grant.
 *
 * saveToCollection: MediaStore (API 29+), so no storage permission is ever needed: Pictures/HQ,
 * Movies/HQ, Music/HQ or Download/HQ. Older Android versions reject; the app falls back to the
 * Storage Access Framework (also permission-free).
 */
class HqMediaModule : Module() {
  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  /** The render executor: one thread, replaced (never reused) after a timeout. */
  @Volatile private var pdfPool: ExecutorService = newPdfPool()
  /** Renders abandoned after a timeout that haven't finished yet. */
  private val stuck = AtomicInteger(0)

  override fun definition() = ModuleDefinition {
    Name("HqMedia")

    Constant("sdkInt") { Build.VERSION.SDK_INT }

    AsyncFunction("renderPdfPage") { fileUri: String, page: Int, width: Int, outUri: String ->
      val src = inside(fileUri, "hq-view")
      val out = inside(outUri, "hq-view")
      if (stuck.get() >= MAX_STUCK) throw MediaException("ERR_PDF_BUSY", "Can't render this PDF")
      val pool = pdfPool
      var abandoned = false
      val task = pool.submit(Callable {
        try {
          renderPage(src, page, width, out)
        } finally {
          // A render that outlived its timeout frees its slot when it finally returns.
          synchronized(stuck) { if (abandoned) stuck.decrementAndGet() }
        }
      })
      try {
        task.get(PDF_TIMEOUT_S, TimeUnit.SECONDS)
      } catch (e: TimeoutException) {
        // N-3: PdfRenderer.render ignores interrupts. Abandon this executor (its one thread finishes
        // or dies with the process) and give the next render a fresh one.
        synchronized(stuck) {
          if (!task.isDone) {
            abandoned = true
            stuck.incrementAndGet()
          }
        }
        task.cancel(true)
        synchronized(stuck) { if (pdfPool === pool) pdfPool = newPdfPool() }
        pool.shutdown()
        throw MediaException("ERR_PDF_TIMEOUT", "The page took too long to render")
      } catch (e: java.util.concurrent.ExecutionException) {
        val cause = e.cause
        throw MediaException("ERR_PDF", if (cause is SecurityException) "This PDF is password-protected" else "Can't render this PDF")
      }
    }

    AsyncFunction("share") { fileUri: String, mime: String, title: String ->
      val file = inside(fileUri, "hq-share")
      val uri = FileProvider.getUriForFile(context, "${context.packageName}.hqshare", file)
      val send = Intent(Intent.ACTION_SEND).apply {
        type = mime
        putExtra(Intent.EXTRA_STREAM, uri)
        clipData = ClipData.newRawUri(file.name, uri)
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      }
      val chooser = Intent.createChooser(send, title).apply { addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION) }
      val activity = appContext.currentActivity
      if (activity != null) activity.startActivity(chooser)
      else context.startActivity(chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    }

    AsyncFunction("saveToCollection") { fileUri: String, name: String, mime: String, collection: String ->
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) throw MediaException("ERR_SAVE_LEGACY", "MediaStore save needs Android 10")
      val file = inside(fileUri, "hq-share")
      val (base, dir) = when (collection) {
        "pictures" -> MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY) to Environment.DIRECTORY_PICTURES
        "movies" -> MediaStore.Video.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY) to Environment.DIRECTORY_MOVIES
        "music" -> MediaStore.Audio.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY) to Environment.DIRECTORY_MUSIC
        else -> MediaStore.Downloads.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY) to Environment.DIRECTORY_DOWNLOADS
      }
      val relative = "$dir/HQ"
      val values = ContentValues().apply {
        put(MediaStore.MediaColumns.DISPLAY_NAME, name)
        put(MediaStore.MediaColumns.MIME_TYPE, mime)
        put(MediaStore.MediaColumns.RELATIVE_PATH, relative)
        put(MediaStore.MediaColumns.IS_PENDING, 1)
      }
      val resolver = context.contentResolver
      val target: Uri = resolver.insert(base, values) ?: throw MediaException("ERR_SAVE", "Couldn't save the file")
      try {
        resolver.openOutputStream(target)?.use { out -> file.inputStream().use { it.copyTo(out) } } ?: throw MediaException("ERR_SAVE", "Couldn't save the file")
        resolver.update(target, ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }, null, null)
      } catch (e: Exception) {
        resolver.delete(target, null, null)
        throw if (e is CodedException) e else MediaException("ERR_SAVE", "Couldn't save the file")
      }
      relative
    }

    OnDestroy { pdfPool.shutdownNow() }
  }

  private fun newPdfPool(): ExecutorService = Executors.newSingleThreadExecutor { r ->
    Thread(r, "hq-pdf").apply { isDaemon = true }
  }

  private companion object {
    const val PDF_TIMEOUT_S = 10L
    /** Abandoned renders allowed to run on (each may hold one bitmap of at most 4096 x 4096). */
    const val MAX_STUCK = 2
  }

  /** A file:// URI that resolves inside cacheDirectory/<sub>/, or a rejection. No other file is touched. */
  private fun inside(fileUri: String, sub: String): File {
    val path = Uri.parse(fileUri).takeIf { it.scheme == "file" }?.path ?: throw MediaException("ERR_PATH", "Not a local file")
    val root = File(context.cacheDir, sub).canonicalFile
    val file = File(path).canonicalFile
    if (!file.path.startsWith(root.path + File.separator)) throw MediaException("ERR_PATH", "Outside the media area")
    return file
  }

  private fun renderPage(src: File, page: Int, width: Int, out: File): Map<String, Int> {
    ParcelFileDescriptor.open(src, ParcelFileDescriptor.MODE_READ_ONLY).use { fd ->
      PdfRenderer(fd).use { renderer ->
        val count = renderer.pageCount
        if (page < 0 || page >= count) throw IllegalArgumentException("page out of range")
        renderer.openPage(page).use { p ->
          // At most 2x the requested width, and never above 4096 px a side (SR-MC-4).
          val w = width.coerceIn(64, 4096)
          val h = (w.toLong() * p.height / maxOf(1, p.width)).toInt().coerceIn(1, 4096)
          val bmp = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
          try {
            bmp.eraseColor(Color.WHITE)
            p.render(bmp, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
            out.parentFile?.mkdirs()
            FileOutputStream(out).use { bmp.compress(Bitmap.CompressFormat.PNG, 100, it) }
          } finally {
            bmp.recycle()
          }
          return mapOf("pageCount" to count, "width" to w, "height" to h)
        }
      }
    }
  }
}

class MediaException(code: String, message: String) : CodedException(code, message, null)

/**
 * HQ's own FileProvider for Share (Anton D3 N-4). A subclass so its manifest entry can't collide
 * with androidx's or expo-file-system's; its paths (res/xml/hq_share_paths.xml) cover only
 * cacheDirectory/hq-share/. Declared in the app manifest by plugins/with-media-share-provider.js:
 * not exported, grantUriPermissions.
 */
class HqShareFileProvider : FileProvider()
