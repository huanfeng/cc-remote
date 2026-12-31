package io.github.huanfeng.ccremote.mobile

import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.ClipData
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.IBinder
import android.provider.DocumentsContract
import android.provider.MediaStore
import android.webkit.MimeTypeMap
import app.tauri.annotation.InvokeArg
import app.tauri.plugin.JSObject

@InvokeArg
class DownloadCreateArgs { lateinit var name: String }

@InvokeArg
class DownloadFileArgs { lateinit var uri: String }

@InvokeArg
class DownloadOpenArgs {
    lateinit var uri: String
    lateinit var name: String
    var share: Boolean = false
}

@InvokeArg
class DownloadNoticeArgs {
    var count: Int = 0
    lateinit var name: String
    var percent: Int = -1
}

/**
 * Where files from a host are saved: a folder the user chose once (Android's folder picker grants it for good),
 * Download/CC-Remote otherwise. The transfer itself is Rust's (mobile/src-tauri/src/downloads.rs); this side
 * makes the files, since only their content:// addresses are open to the app.
 */
internal class HostDownloads(private val activity: Activity) {
    private val resolver = activity.contentResolver
    private val prefs = activity.getSharedPreferences("cc-mobile", Context.MODE_PRIVATE)
    private val chosen get() = prefs.getString("downloadFolder", null)?.let(Uri::parse)

    fun pickIntent(): Intent = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE)
        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION)

    fun choose(tree: Uri) {
        resolver.takePersistableUriPermission(tree, ACCESS)
        prefs.edit().putString("downloadFolder", tree.toString()).commit()
        // Folders chosen before stay granted: files saved there still open from the list.
    }

    fun reset() { prefs.edit().remove("downloadFolder").commit() }

    /** custom: a chosen folder; available: it still exists and may be written to. */
    fun folder() = JSObject().apply {
        val tree = chosen
        put("custom", tree != null)
        put("name", if (tree == null) "Download/CC-Remote" else label(tree))
        put("available", tree == null || writable(tree))
    }

    private fun root(tree: Uri) = DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree))

    /** "primary:Documents/CC" → "Documents/CC"; other providers say their folder's own name. */
    private fun label(tree: Uri): String {
        val id = DocumentsContract.getTreeDocumentId(tree)
        if (tree.authority == "com.android.externalstorage.documents") return id.substringAfter(':').ifEmpty { id }
        return column(root(tree), DocumentsContract.Document.COLUMN_DISPLAY_NAME) ?: id
    }

    private fun writable(tree: Uri): Boolean =
        resolver.persistedUriPermissions.any { it.uri == tree && it.isWritePermission } &&
            column(root(tree), DocumentsContract.Document.COLUMN_DOCUMENT_ID) != null

    private fun column(uri: Uri, name: String): String? = try {
        resolver.query(uri, arrayOf(name), null, null, null)?.use { if (it.moveToFirst()) it.getString(0) else null }
    } catch (_: Exception) { null }

    fun create(requested: String): JSObject {
        val name = DownloadNames.safe(requested)
        val mime = mimeOf(name)
        val tree = chosen
        val uri = if (tree == null) {
            resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, ContentValues().apply {
                put(MediaStore.Downloads.DISPLAY_NAME, name)
                put(MediaStore.Downloads.MIME_TYPE, mime)
                put(MediaStore.Downloads.RELATIVE_PATH, "${Environment.DIRECTORY_DOWNLOADS}/CC-Remote")
                put(MediaStore.Downloads.IS_PENDING, 1)
            })
        } else {
            check(writable(tree)) { "folder-unavailable" }
            DocumentsContract.createDocument(resolver, root(tree), mime, name)
        } ?: error("folder-unavailable")
        try {
            // The name may have got a number: a file of that name was there already.
            val saved = column(uri, MediaStore.MediaColumns.DISPLAY_NAME) ?: name
            val file = resolver.openFileDescriptor(uri, "rw") ?: error("folder-unavailable")
            return JSObject().apply { put("uri", uri.toString()); put("name", saved); put("fd", file.detachFd()) }
        } catch (failure: Exception) { delete(uri.toString()); throw failure }
    }

    fun finish(address: String) {
        val uri = Uri.parse(address)
        if (uri.authority != MediaStore.AUTHORITY) return
        check(resolver.update(uri, ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }, null, null) == 1) { "file is gone" }
    }

    fun delete(address: String) {
        if (address.isEmpty()) return
        val uri = Uri.parse(address)
        try {
            if (uri.authority == MediaStore.AUTHORITY) resolver.delete(uri, null, null)
            else DocumentsContract.deleteDocument(resolver, uri)
        } catch (_: Exception) { /* already gone */ }
    }

    fun openIntent(address: String, name: String, share: Boolean): Intent {
        val uri = Uri.parse(address)
        resolver.openFileDescriptor(uri, "r")?.close() ?: throw java.io.FileNotFoundException()
        val mime = mimeOf(name)
        val intent = if (share) Intent(Intent.ACTION_SEND).setType(mime).putExtra(Intent.EXTRA_STREAM, uri)
            else Intent(Intent.ACTION_VIEW).setDataAndType(uri, mime)
        intent.clipData = ClipData.newRawUri(name, uri)
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        // An app opens the file at once when it is the only one or the user's default; sharing always asks.
        return if (share) Intent.createChooser(intent, null).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION) else intent
    }

    private fun mimeOf(name: String) =
        MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substringAfterLast('.', "").lowercase()) ?: "application/octet-stream"

    fun notice(args: DownloadNoticeArgs) {
        val intent = Intent(activity, DownloadService::class.java)
            .putExtra("count", args.count).putExtra("name", args.name).putExtra("percent", args.percent)
        // Refused in the background when it does not run yet: the download goes on for as long as Android lets it.
        try {
            if (args.count > 0 && !DownloadService.running) activity.startForegroundService(intent)
            else if (DownloadService.running) activity.startService(intent)
        } catch (_: IllegalStateException) { }
    }

    private companion object {
        const val ACCESS = Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION
    }
}

/** File names a host may have but Android's storage may not. */
internal object DownloadNames {
    private const val MAX_BYTES = 200

    fun safe(name: String): String {
        val clean = name.map { if (it < ' ' || it == '\u007f' || it in "\\/:*?\"<>|") '_' else it }.joinToString("").trim().trimStart('.').trimEnd('.', ' ')
        if (clean.isEmpty()) return "download"
        if (clean.toByteArray().size <= MAX_BYTES) return clean
        val extension = clean.substringAfterLast('.', "").takeIf { it.isNotEmpty() && it.length <= 10 }?.let { ".$it" } ?: ""
        var stem = clean.removeSuffix(extension)
        while ((stem + extension).toByteArray().size > MAX_BYTES) {
            stem = stem.dropLast(if (stem.last().isLowSurrogate()) 2 else 1)
        }
        return stem + extension
    }
}

/** Shows the running downloads, and keeps Android from freezing the app meanwhile. */
class DownloadService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val count = intent?.getIntExtra("count", 0) ?: 0
        val percent = intent?.getIntExtra("percent", -1) ?: -1
        val name = intent?.getStringExtra("name").orEmpty()
        getSystemService(NotificationManager::class.java).createNotificationChannel(
            NotificationChannel(CHANNEL, getString(R.string.download_channel), NotificationManager.IMPORTANCE_LOW))
        val open = packageManager.getLaunchIntentForPackage(packageName)?.let {
            PendingIntent.getActivity(this, 1, it, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        }
        val notification = Notification.Builder(this, CHANNEL)
            .setSmallIcon(android.R.drawable.stat_sys_download)
            .setContentTitle(if (count > 1) getString(R.string.download_many, count) else name)
            .setProgress(100, percent.coerceAtLeast(0), percent < 0)
            .setVisibility(Notification.VISIBILITY_PRIVATE)
            .setContentIntent(open)
            .setOngoing(true).setOnlyAlertOnce(true)
            .build()
        // Every start asked for the foreground must enter it, the one that ends it too.
        try {
            if (Build.VERSION.SDK_INT >= 29) startForeground(ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
            running = true
        } catch (_: IllegalStateException) { stop() }
        if (count == 0) stop()
        return START_NOT_STICKY
    }

    /** Android 15 ends this type of service after six hours a day. */
    override fun onTimeout(startId: Int, fgsType: Int) = stop()

    private fun stop() {
        running = false
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    override fun onDestroy() { running = false; super.onDestroy() }

    companion object {
        private const val CHANNEL = "downloads"
        private const val ID = 7301
        @Volatile var running = false
            private set
    }
}
