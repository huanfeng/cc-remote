package io.github.huanfeng.ccremote.mobile

import android.Manifest
import android.app.Activity
import android.app.DownloadManager
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.provider.Settings
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.FileProvider
import androidx.activity.result.ActivityResult
import app.tauri.PermissionState
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.Permission
import app.tauri.annotation.PermissionCallback
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File
import java.net.URL
import java.security.KeyStore
import java.security.MessageDigest
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicReference
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import javax.net.ssl.HttpsURLConnection
import org.json.JSONObject

@InvokeArg
class VaultArgs { lateinit var value: String }

@InvokeArg
class HostConfigArgs { lateinit var value: String }

class UpdateFileProvider : FileProvider()

/** Serial worker owns update/download state. Only intents run on the UI thread. */
/** Android 17 (API 37) cuts apps targeting it off the local network (192.168.x.x, 10.x.x.x, .local ...) until
 * the user grants this: connections to a LAN host just time out. Spelled out, the constant is API 37 only. */
private const val ACCESS_LOCAL_NETWORK = "android.permission.ACCESS_LOCAL_NETWORK"
private const val LOCAL_NETWORK_SDK = 37

@TauriPlugin(permissions = [
    Permission(alias = "notifications", strings = [Manifest.permission.POST_NOTIFICATIONS]),
    Permission(alias = "localNetwork", strings = [ACCESS_LOCAL_NETWORK]),
])
class MobilePlugin(private val activity: Activity) : Plugin(activity) {
    private val worker = Executors.newSingleThreadExecutor()
    private val prefs = activity.getSharedPreferences("cc-mobile", Context.MODE_PRIVATE)
    private val manager = activity.getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager
    private val manifestUrl = "https://github.com/huanfeng/cc-remote/releases/latest/download/android-latest.json"
    private var phase = prefs.getString("phase", "idle") ?: "idle"
    private var error = ""
    private var downloaded = 0L
    private var total = 0L
    private val installed get() = activity.packageManager.getPackageInfo(activity.packageName, PackageManager.GET_SIGNING_CERTIFICATES)
    private val manifest get() = prefs.getString("manifest", null)?.let { JSONObject(it) }
    private val notifications = SessionNotifications(activity)
    private val hostDownloads = HostDownloads(activity)
    /** Apart from the update worker, whose checks may wait on the network. */
    private val files = Executors.newSingleThreadExecutor()
    private val notificationTarget = AtomicReference<NotificationTarget>()
    private var notificationWebView: WebView? = null

    override fun load(webView: WebView) {
        notificationWebView = webView
        activity.intent?.let { openNotification(it, launch = true) }
        val owner = activity as? AppCompatActivity ?: return
        owner.onBackPressedDispatcher.addCallback(owner, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                webView.evaluateJavascript("Boolean(window.__CC_MOBILE_BACK__ && window.__CC_MOBILE_BACK__())") { handled ->
                    if (handled != "true") activity.moveTaskToBack(true)
                }
            }
        })
    }

    override fun onNewIntent(intent: Intent) = openNotification(intent, launch = false)

    private fun openNotification(intent: Intent, launch: Boolean) {
        val target = notifications.takeTarget(intent, launch) ?: return
        notificationTarget.set(target)
        notificationWebView?.let { webView ->
            webView.post { webView.evaluateJavascript("window.dispatchEvent(new Event('mobile-notification-click'))", null) }
        }
    }

    @Command fun notificationTakeTarget(invoke: Invoke) = invoke.resolve(JSObject().apply {
        notificationTarget.getAndSet(null)?.let { target ->
            put("hostId", target.hostId)
            put("sessionId", target.sessionId)
        }
    })

    @Command fun notificationStatus(invoke: Invoke) = invoke.resolve(notificationPermission())

    @Command fun notificationRequest(invoke: Invoke) = notificationAction(invoke) {
        val state = getPermissionState("notifications")
        if (notifications.allowed()) invoke.resolve(notificationPermission())
        else if (Build.VERSION.SDK_INT >= 33 && (state == PermissionState.PROMPT || state == PermissionState.PROMPT_WITH_RATIONALE)) {
            requestPermissionForAlias("notifications", invoke, "notificationPermissionResult")
        } else {
            notifications.openSettings()
            invoke.resolve(notificationPermission())
        }
    }

    @PermissionCallback
    private fun notificationPermissionResult(invoke: Invoke) = invoke.resolve(notificationPermission())

    @Command fun notificationSettings(invoke: Invoke) = notificationAction(invoke) {
        notifications.openSettings()
        invoke.resolve()
    }

    @Command fun notificationShow(invoke: Invoke) = notificationAction(invoke) {
        notifications.show(invoke.parseArgs(SessionNotificationArgs::class.java).notification)
        invoke.resolve()
    }

    @Command fun notificationDismiss(invoke: Invoke) = notificationAction(invoke) {
        val target = invoke.parseArgs(NotificationTargetArgs::class.java)
        notifications.dismiss(target.hostId, target.sessionId)
        invoke.resolve()
    }

    private fun notificationPermission() = JSObject().apply { put("allowed", notifications.allowed()) }

    /** required: this Android asks for it at all; allowed: granted (or not required); state: what asking would do. */
    private fun localNetworkPermission() = JSObject().apply {
        val required = Build.VERSION.SDK_INT >= LOCAL_NETWORK_SDK
        val state = if (required) getPermissionState("localNetwork") else PermissionState.GRANTED
        put("required", required)
        put("allowed", state == PermissionState.GRANTED)
        put("state", when (state) {
            PermissionState.GRANTED -> "granted"
            PermissionState.PROMPT, PermissionState.PROMPT_WITH_RATIONALE -> "prompt"
            else -> "denied"
        })
    }

    @Command fun localNetworkStatus(invoke: Invoke) = invoke.resolve(localNetworkPermission())

    /** Asks the user; once they said no for good, opens the app's settings where it can still be switched on. */
    @Command fun localNetworkRequest(invoke: Invoke) = notificationAction(invoke) {
        if (Build.VERSION.SDK_INT < LOCAL_NETWORK_SDK) { invoke.resolve(localNetworkPermission()); return@notificationAction }
        when (getPermissionState("localNetwork")) {
            PermissionState.GRANTED -> invoke.resolve(localNetworkPermission())
            PermissionState.PROMPT, PermissionState.PROMPT_WITH_RATIONALE ->
                requestPermissionForAlias("localNetwork", invoke, "localNetworkPermissionResult")
            else -> {
                activity.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${activity.packageName}"))
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                invoke.resolve(localNetworkPermission())
            }
        }
    }

    @PermissionCallback
    private fun localNetworkPermissionResult(invoke: Invoke) = invoke.resolve(localNetworkPermission())

    private fun notificationAction(invoke: Invoke, action: () -> Unit) = activity.runOnUiThread {
        try { action() }
        catch (failure: Exception) { invoke.reject(failure.message ?: failure.javaClass.simpleName) }
    }
    private fun state(): JSObject = JSObject().apply {
        put("phase", phase); put("currentVersion", installed.versionName)
        put("versionName", manifest?.optString("versionName")); put("downloaded", downloaded); put("total", total)
        put("installAllowed", activity.packageManager.canRequestPackageInstalls())
        put("fileName", prefs.getString("fileName", null)); put("error", error)
    }
    private fun savePhase(value: String) { phase = value; prefs.edit().putString("phase", value).commit() }
    private fun task(invoke: Invoke, action: () -> Unit) {
        worker.execute {
            try { error = ""; action(); invoke.resolve(state()) }
            catch (failure: Exception) { error = failure.message ?: failure.javaClass.simpleName; invoke.reject(error) }
        }
    }
    @Command fun status(invoke: Invoke) = task(invoke) { reconcile() }
    @Command fun check(invoke: Invoke) = task(invoke) {
        reconcile()
        if (phase == "downloading" || phase == "ready" || phase == "installer") return@task
        val connection = URL(manifestUrl).openConnection() as HttpsURLConnection
        connection.connectTimeout = 15000; connection.readTimeout = 15000
        try {
            check(connection.responseCode == 200) { "无法检查更新：HTTP ${connection.responseCode}" }
            val bytes = connection.inputStream.use { source ->
                val out = java.io.ByteArrayOutputStream(); val buffer = ByteArray(4096)
                while (true) { val count = source.read(buffer); if (count < 0) break; check(out.size() + count <= 65536) { "更新清单过大" }; out.write(buffer, 0, count) }
                out.toByteArray()
            }
            val candidate = UpdatePolicy.readSigned(bytes, installed.signingInfo?.apkContentsSigners.orEmpty().map { it.toByteArray() })
            UpdatePolicy.validate(candidate, Build.VERSION.SDK_INT, Build.SUPPORTED_ABIS.toList())
            if (candidate.getLong("versionCode") <= installed.longVersionCode) { savePhase("idle"); return@task }
            prefs.edit().putString("manifest", candidate.toString()).commit(); savePhase("available")
        } finally { connection.disconnect() }
    }
    @Command fun download(invoke: Invoke) = task(invoke) {
        reconcile(); check(phase == "available" || phase == "error") { "没有可下载的更新" }
        val update = manifest ?: error("没有更新清单")
        UpdatePolicy.validate(update, Build.VERSION.SDK_INT, Build.SUPPORTED_ABIS.toList())
        check(update.getLong("versionCode") > installed.longVersionCode) { "版本已更新" }
        val previous = prefs.getLong("downloadId", -1); if (previous != -1L) manager.remove(previous)
        val name = "cc-remote-${update.getLong("versionCode")}-${System.currentTimeMillis()}.apk"
        val request = DownloadManager.Request(Uri.parse(update.getString("url")))
            .setTitle("CC Remote ${update.getString("versionName")}")
            .setMimeType("application/vnd.android.package-archive")
            .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
            .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, "CC-Remote/$name")
        val id = manager.enqueue(request)
        prefs.edit().putLong("downloadId", id).putString("fileName", name).commit()
        downloaded = 0; total = update.getLong("size"); savePhase("downloading")
    }
    private fun reconcile() {
        val update = manifest ?: return
        if (installed.longVersionCode >= update.getLong("versionCode")) {
            prefs.edit().remove("manifest").remove("downloadId").remove("fileName").commit()
            File(activity.filesDir, "updates/update.apk").delete(); savePhase("idle"); return
        }
        if (phase != "downloading") return
        manager.query(DownloadManager.Query().setFilterById(prefs.getLong("downloadId", -1))).use { cursor ->
            if (!cursor.moveToFirst()) { savePhase("error"); error = "下载任务不存在，请重试"; return }
            downloaded = cursor.getLong(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_BYTES_DOWNLOADED_SO_FAR))
            total = cursor.getLong(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_TOTAL_SIZE_BYTES)).coerceAtLeast(0)
            when (cursor.getInt(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS))) {
                DownloadManager.STATUS_SUCCESSFUL -> {
                    try { verifiedApk(); savePhase("ready") }
                    catch (failure: Exception) { manager.remove(prefs.getLong("downloadId", -1)); savePhase("error"); throw failure }
                }
                DownloadManager.STATUS_FAILED -> { savePhase("error"); error = "下载失败（${cursor.getInt(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_REASON))}），请重试" }
            }
        }
    }
    /** Re-copy and revalidate public Downloads before installation to prevent replacement. */
    private fun verifiedApk(): File {
        val update = manifest ?: error("更新清单不存在")
        val uri = manager.getUriForDownloadedFile(prefs.getLong("downloadId", -1)) ?: error("下载文件不存在，请重新下载")
        val file = File(File(activity.filesDir, "updates").apply { mkdirs() }, "update.apk")
        val digest = MessageDigest.getInstance("SHA-256"); var count = 0L
        try {
            activity.contentResolver.openInputStream(uri)!!.use { source -> file.outputStream().use { target ->
                val buffer = ByteArray(64 * 1024)
                while (true) { val size = source.read(buffer); if (size < 0) break; count += size
                    check(count <= update.getLong("size")) { "安装包大小不匹配" }; digest.update(buffer, 0, size); target.write(buffer, 0, size) }
            } }
            check(count == update.getLong("size")) { "安装包下载不完整" }
            check(digest.digest().joinToString("") { "%02x".format(it) }.equals(update.getString("sha256"), true)) { "安装包校验失败" }
            val archive = activity.packageManager.getPackageArchiveInfo(file.absolutePath, PackageManager.GET_SIGNING_CERTIFICATES) ?: error("无法读取安装包")
            check(archive.packageName == activity.packageName) { "安装包应用 ID 不匹配" }
            check(archive.longVersionCode == update.getLong("versionCode") && archive.longVersionCode > installed.longVersionCode) { "安装包版本不匹配" }
            check(archive.applicationInfo?.minSdkVersion?.let { it <= Build.VERSION.SDK_INT } == true) { "安装包不支持此系统" }
            val original = installed.signingInfo?.apkContentsSigners?.map { it.toCharsString() }?.toSet()
            val incoming = archive.signingInfo?.apkContentsSigners?.map { it.toCharsString() }?.toSet()
            check(!original.isNullOrEmpty() && original == incoming) { "安装包签名与当前应用不一致" }
            return file
        } catch (failure: Exception) { file.delete(); throw failure }
    }
    private fun launch(invoke: Invoke, intent: Intent) {
        activity.runOnUiThread {
            try { activity.startActivity(intent); invoke.resolve(state()) }
            catch (_: android.content.ActivityNotFoundException) { invoke.reject("未找到可处理的系统应用，请在文件管理中打开 Downloads/CC-Remote/${prefs.getString("fileName", "")}") }
            catch (failure: Exception) { invoke.reject(failure.message ?: "无法打开系统界面") }
        }
    }
    @Command fun install(invoke: Invoke) {
        worker.execute {
            try {
                reconcile(); check(phase == "ready" || phase == "installer") { "请先完成下载和校验" }
                val apk = verifiedApk()
                // 未授权“安装未知应用”时先跳授权页；前端在回到前台后会自动重试安装。
                if (!activity.packageManager.canRequestPackageInstalls()) {
                    launch(invoke, Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${activity.packageName}")))
                    return@execute
                }
                val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.updates", apk)
                savePhase("installer")
                launch(invoke, Intent(Intent.ACTION_VIEW).setDataAndType(uri, "application/vnd.android.package-archive").addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION))
            } catch (failure: Exception) { invoke.reject(failure.message ?: "安装失败") }
        }
    }
    @Command fun authorize(invoke: Invoke) = launch(invoke, Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${activity.packageName}")))
    @Command fun downloads(invoke: Invoke) = launch(invoke, Intent(DownloadManager.ACTION_VIEW_DOWNLOADS))

    private fun files(invoke: Invoke, action: () -> JSObject?) = files.execute {
        try { action()?.let(invoke::resolve) ?: invoke.resolve() }
        catch (failure: Exception) { invoke.reject(failure.message ?: failure.javaClass.simpleName) }
    }

    @Command fun downloadFolder(invoke: Invoke) = files(invoke) { hostDownloads.folder() }
    @Command fun downloadResetFolder(invoke: Invoke) = files(invoke) { hostDownloads.reset(); hostDownloads.folder() }
    @Command fun downloadPickFolder(invoke: Invoke) = activity.runOnUiThread {
        try { startActivityForResult(invoke, hostDownloads.pickIntent(), "downloadFolderPicked") }
        catch (_: android.content.ActivityNotFoundException) { invoke.reject("no-picker") }
    }

    /** Backing out of the picker keeps the folder as it was. */
    @ActivityCallback
    private fun downloadFolderPicked(invoke: Invoke, result: ActivityResult) = files(invoke) {
        if (result.resultCode == Activity.RESULT_OK) result.data?.data?.let(hostDownloads::choose)
        hostDownloads.folder()
    }

    @Command fun downloadCreate(invoke: Invoke) = files(invoke) { hostDownloads.create(invoke.parseArgs(DownloadCreateArgs::class.java).name) }
    @Command fun downloadFinish(invoke: Invoke) = files(invoke) { hostDownloads.finish(invoke.parseArgs(DownloadFileArgs::class.java).uri); null }
    @Command fun downloadDelete(invoke: Invoke) = files(invoke) { hostDownloads.delete(invoke.parseArgs(DownloadFileArgs::class.java).uri); null }
    @Command fun downloadNotice(invoke: Invoke) = files(invoke) { hostDownloads.notice(invoke.parseArgs(DownloadNoticeArgs::class.java)); null }
    @Command fun downloadOpen(invoke: Invoke) = files.execute {
        val args = invoke.parseArgs(DownloadOpenArgs::class.java)
        val intent = try { hostDownloads.openIntent(args.uri, args.name, args.share) }
            catch (_: Exception) { invoke.reject("missing"); return@execute }
        activity.runOnUiThread {
            try { activity.startActivity(intent); invoke.resolve() }
            catch (_: android.content.ActivityNotFoundException) { invoke.reject("no-app") }
            catch (failure: Exception) { invoke.reject(failure.message ?: failure.javaClass.simpleName) }
        }
    }

    @Command fun exportHostConfig(invoke: Invoke) {
        val args = invoke.parseArgs(HostConfigArgs::class.java)
        worker.execute {
            try {
                val bytes = args.value.toByteArray(Charsets.UTF_8)
                check(bytes.size <= 64 * 1024) { "配置文件过大" }
                val resolver = activity.contentResolver
                val values = ContentValues().apply {
                    put(MediaStore.Downloads.DISPLAY_NAME, "cc-remote-host.json")
                    put(MediaStore.Downloads.MIME_TYPE, "application/json")
                    put(MediaStore.Downloads.RELATIVE_PATH, "${Environment.DIRECTORY_DOWNLOADS}/CC-Remote")
                    put(MediaStore.Downloads.IS_PENDING, 1)
                }
                val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                    ?: error("无法创建配置文件")
                try {
                    val output = resolver.openOutputStream(uri) ?: error("无法打开配置文件")
                    output.use { it.write(bytes) }
                    values.clear()
                    values.put(MediaStore.Downloads.IS_PENDING, 0)
                    check(resolver.update(uri, values, null, null) == 1) { "无法完成配置文件保存" }
                } catch (failure: Exception) {
                    resolver.delete(uri, null, null)
                    throw failure
                }
                invoke.resolve(JSObject())
            } catch (failure: Exception) {
                invoke.reject(failure.message ?: "无法保存配置文件")
            }
        }
    }

    private fun key(): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }; val alias = "cc-remote-hosts"
        return (store.getKey(alias, null) as? SecretKey) ?: KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply {
            init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build())
        }.generateKey()
    }
    @Command fun vaultRead(invoke: Invoke) {
        worker.execute {
            try {
                val stored = prefs.getString("hosts", null)
                val value = if (stored == null) "" else {
                    val envelope = JSONObject(stored); val cipher = Cipher.getInstance("AES/GCM/NoPadding")
                    cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, Base64.decode(envelope.getString("iv"), Base64.NO_WRAP)))
                    String(cipher.doFinal(Base64.decode(envelope.getString("data"), Base64.NO_WRAP)), Charsets.UTF_8)
                }
                invoke.resolve(JSObject().apply { put("value", value) })
            } catch (_: Exception) { invoke.reject("无法解密本机服务器配置；请检查设备密钥存储") }
        }
    }
    @Command fun vaultWrite(invoke: Invoke) {
        val args = invoke.parseArgs(VaultArgs::class.java)
        worker.execute {
            try {
                check(args.value.length <= 1024 * 1024) { "服务器配置过大" }; JSONObject(args.value)
                val cipher = Cipher.getInstance("AES/GCM/NoPadding"); cipher.init(Cipher.ENCRYPT_MODE, key())
                val encrypted = cipher.doFinal(args.value.toByteArray(Charsets.UTF_8))
                val envelope = JSONObject().put("iv", Base64.encodeToString(cipher.iv, Base64.NO_WRAP)).put("data", Base64.encodeToString(encrypted, Base64.NO_WRAP))
                check(prefs.edit().putString("hosts", envelope.toString()).commit()) { "保存服务器配置失败" }; invoke.resolve(JSObject())
            } catch (failure: Exception) { invoke.reject(failure.message ?: "保存失败") }
        }
    }
}
