package com.shm.responder

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import android.util.Log
import androidx.core.app.NotificationCompat
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage

class ShmFirebaseMessagingService : FirebaseMessagingService() {

    override fun onNewToken(token: String) {
        super.onNewToken(token)
        val session = AppSessionManager(this)
        if (!session.store.hasSession()) return
        Thread {
            runCatching {
                session.apiClient().registerDeviceToken(token)
                val userId = session.store.getUserId()
                if (userId.isNotBlank()) {
                    session.store.saveRegisteredFcm(token, userId)
                }
            }.onFailure {
                Log.w("SHM-FCM", "Token refresh registration failed: ${it.message}")
            }
        }.start()
    }

    override fun onMessageReceived(message: RemoteMessage) {
        super.onMessageReceived(message)
        val parsed = ShmPayloadParser.parsePushData(message.data, message.notification != null)
        if (parsed.isSilent) {
            getSharedPreferences("shm_sync_prefs", Context.MODE_PRIVATE)
                .edit()
                .putLong("last_silent_sync_ms", System.currentTimeMillis())
                .apply()
            return
        }

        val title = message.notification?.title ?: message.data["title"] ?: "SHM Incident Alert"
        val body = message.notification?.body ?: message.data["body"] ?: "An incident requires attention."
        showNotification(title, body, parsed.workspaceId, parsed.incidentId, parsed.notificationId)
    }

    private fun showNotification(
        title: String,
        body: String,
        workspaceId: String,
        incidentId: String,
        notificationId: String,
    ) {
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val channelId = "shm_incidents"
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                channelId,
                "Incident Alerts",
                NotificationManager.IMPORTANCE_HIGH,
            ).apply {
                description = "High-priority service incident alerts from SHM"
            }
            manager.createNotificationChannel(channel)
        }

        val intent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
            putExtra(EXTRA_WORKSPACE_ID, workspaceId)
            putExtra(EXTRA_INCIDENT_ID, incidentId)
            putExtra(EXTRA_NOTIFICATION_ID, notificationId)
        }
        val pendingIntent = PendingIntent.getActivity(
            this,
            (incidentId.ifBlank { notificationId }.hashCode()),
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val notif = NotificationCompat.Builder(this, channelId)
            .setSmallIcon(android.R.drawable.ic_dialog_alert)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setContentIntent(pendingIntent)
            .build()
        manager.notify(System.currentTimeMillis().toInt(), notif)
    }

    companion object {
        const val EXTRA_WORKSPACE_ID = "extra_workspace_id"
        const val EXTRA_INCIDENT_ID = "extra_incident_id"
        const val EXTRA_NOTIFICATION_ID = "extra_notification_id"
    }
}
