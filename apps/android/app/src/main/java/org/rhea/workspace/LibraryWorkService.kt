package org.rhea.workspace

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.IBinder

/** Heavy library work is owned by the app process, independently of the screen. */
internal object LibraryWork {
    data class Operation(val title: String, val screen: Class<*>, val cancel: () -> Unit)

    var current: Operation? = null
        private set

    fun start(context: Context, title: String, screen: Class<*>, cancel: () -> Unit): Operation? {
        if (current != null) return null
        val operation = Operation(title, screen, cancel)
        current = operation
        try {
            context.startForegroundService(Intent(context, LibraryWorkService::class.java))
        } catch (_: IllegalStateException) {
            current = null
            return null
        } catch (_: SecurityException) {
            current = null
            return null
        }
        return operation
    }

    fun finish(operation: Operation) {
        if (current === operation) current = null
        // The service notices completion via its main-thread check. This also covers work
        // that finishes before Android delivers the startForegroundService intent.
    }
}

class LibraryWorkService : Service() {
    private val handler = android.os.Handler(android.os.Looper.getMainLooper())
    private val check = object : Runnable {
        override fun run() {
            if (LibraryWork.current == null) {
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
            } else handler.postDelayed(this, 500)
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val operation = LibraryWork.current
        val manager = getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(NotificationChannel(CHANNEL, "Organização da biblioteca",
            NotificationManager.IMPORTANCE_LOW))
        val open = PendingIntent.getActivity(this, 1, Intent(this, operation?.screen ?: AlphaHomeActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val cancel = PendingIntent.getService(this, 2, Intent(this, LibraryWorkService::class.java).setAction(CANCEL),
            PendingIntent.FLAG_IMMUTABLE)
        val notification = Notification.Builder(this, CHANNEL)
            .setSmallIcon(android.R.drawable.stat_notify_sync)
            .setContentTitle(operation?.title ?: "Organização da biblioteca")
            .setContentText("Em andamento")
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setContentIntent(open)
            .addAction(Notification.Action.Builder(null, "Pausar", cancel).build())
            .build()
        startForeground(NOTIFICATION, notification)
        if (intent?.action == CANCEL) operation?.cancel?.invoke()
        handler.removeCallbacks(check)
        handler.post(check)
        return START_NOT_STICKY
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        LibraryWork.current?.cancel?.invoke()
        super.onTaskRemoved(rootIntent)
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        LibraryWork.current?.cancel?.invoke()
        stopSelf(startId)
    }

    override fun onDestroy() {
        handler.removeCallbacks(check)
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private companion object {
        const val CHANNEL = "rhea-library-work"
        const val NOTIFICATION = 203
        const val CANCEL = "org.rhea.workspace.PAUSE_LIBRARY"
    }
}

internal fun android.app.Activity.offerLibraryNotifications() {
    if (android.os.Build.VERSION.SDK_INT < 33) return
    val permission = android.Manifest.permission.POST_NOTIFICATIONS
    if (checkSelfPermission(permission) == android.content.pm.PackageManager.PERMISSION_GRANTED) return
    val preferences = getSharedPreferences("library-work", Context.MODE_PRIVATE)
    if (preferences.getBoolean("notifications-asked", false)) return
    preferences.edit().putBoolean("notifications-asked", true).apply()
    requestPermissions(arrayOf(permission), 204)
}
