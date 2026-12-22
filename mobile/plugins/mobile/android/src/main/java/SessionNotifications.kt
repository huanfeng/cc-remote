package io.github.huanfeng.ccremote.mobile

import android.Manifest
import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import app.tauri.annotation.InvokeArg
import java.util.UUID

@InvokeArg
class SessionNotification {
    lateinit var hostId: String
    lateinit var sessionId: String
    lateinit var event: String
    lateinit var title: String
    lateinit var body: String
    lateinit var publicTitle: String
}

@InvokeArg
class SessionNotificationArgs { lateinit var notification: SessionNotification }

@InvokeArg
class NotificationTargetArgs {
    lateinit var hostId: String
    lateinit var sessionId: String
}

internal data class NotificationTarget(val hostId: String, val sessionId: String)

internal class SessionNotifications(private val activity: Activity) {
    private enum class Channel(val event: String, val label: Int, val importance: Int) {
        WAITING("waiting", R.string.session_notification_waiting, NotificationManager.IMPORTANCE_HIGH),
        DONE("done", R.string.session_notification_done, NotificationManager.IMPORTANCE_LOW),
        FAILED("failed", R.string.session_notification_failed, NotificationManager.IMPORTANCE_DEFAULT);

        val id get() = "sessions-$event"
    }

    private val manager = activity.getSystemService(NotificationManager::class.java)
    private val prefs = activity.getSharedPreferences("cc-session-notifications", Context.MODE_PRIVATE)
    private val openAction = "${activity.packageName}.OPEN_SESSION_NOTIFICATION"
    private var channelsCreated = false

    fun allowed(): Boolean =
        manager.areNotificationsEnabled() && (Build.VERSION.SDK_INT < 33 ||
            activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED)

    private fun createChannels() {
        if (channelsCreated) return
        manager.createNotificationChannels(Channel.entries.map { channel ->
            NotificationChannel(channel.id, activity.getString(channel.label), channel.importance).apply {
                lockscreenVisibility = Notification.VISIBILITY_PRIVATE
                enableVibration(channel == Channel.WAITING)
                if (channel == Channel.DONE) setSound(null, null)
            }
        })
        channelsCreated = true
    }

    fun openSettings() {
        createChannels()
        activity.startActivity(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
            .putExtra(Settings.EXTRA_APP_PACKAGE, activity.packageName))
    }

    fun show(notification: SessionNotification) {
        if (!allowed()) return
        val channel = Channel.entries.single { it.event == notification.event }
        val target = checkedTarget(notification.hostId, notification.sessionId)
            ?: throw IllegalArgumentException("Invalid session notification target")
        createChannels()
        val uri = targetUri(target)
        // The launcher activity is exported. Accept notification routes only when created by this app.
        val nonce = prefs.getString("nonce", null) ?: UUID.randomUUID().toString().also {
            prefs.edit().putString("nonce", it).apply()
        }
        val intent = Intent(activity, activity.javaClass).setAction(openAction).setData(uri)
            .putExtra("notificationNonce", nonce)
            .putExtra("notificationId", UUID.randomUUID().toString())
        val click = PendingIntent.getActivity(activity, 0, intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)

        val publicVersion = Notification.Builder(activity, channel.id)
            .setSmallIcon(R.drawable.ic_session_notification)
            .setContentTitle(notification.publicTitle.take(200))
            .build()
        manager.notify(uri.toString(), 0, Notification.Builder(activity, channel.id)
            .setSmallIcon(R.drawable.ic_session_notification)
            .setContentTitle(notification.title.take(200))
            .setContentText(notification.body.take(400))
            .setVisibility(Notification.VISIBILITY_PRIVATE)
            .setPublicVersion(publicVersion)
            .setContentIntent(click)
            .setAutoCancel(true)
            .build())
    }

    fun dismiss(hostId: String, sessionId: String) {
        val target = checkedTarget(hostId, sessionId) ?: return
        manager.cancel(targetUri(target).toString(), 0)
    }

    /** launch: the intent the activity was created with. After the process was killed in the background, Android
     * creates the activity again with that same intent, extras included: only the first time is it a click. */
    fun takeTarget(intent: Intent, launch: Boolean): NotificationTarget? {
        if (intent.action != openAction) return null
        val nonce = prefs.getString("nonce", null) ?: return null
        if (intent.getStringExtra("notificationNonce") != nonce) return null
        val path = intent.data?.pathSegments ?: return null
        if (path.size != 2) return null
        intent.removeExtra("notificationNonce")
        if (launch) {
            val id = intent.getStringExtra("notificationId") ?: return null
            if (prefs.getString("launchedBy", null) == id) return null
            prefs.edit().putString("launchedBy", id).commit()
        }
        return checkedTarget(path[0], path[1])
    }

    private fun checkedTarget(hostId: String, sessionId: String): NotificationTarget? =
        if (hostId.isBlank() || sessionId.isBlank() || hostId.length > 256 || sessionId.length > 256) null
        else NotificationTarget(hostId, sessionId)

    private fun targetUri(target: NotificationTarget): Uri =
        Uri.Builder().scheme("cc-remote-notification").authority(activity.packageName)
            .appendPath(target.hostId).appendPath(target.sessionId).build()
}
