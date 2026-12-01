package com.shm.responder

import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.os.Build
import android.util.Log
import androidx.core.app.NotificationCompat
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage

class ShmFirebaseMessagingService : FirebaseMessagingService() {

    override fun onNewToken(token: String) {
        super.onNewToken(token)
        val prefs = getSharedPreferences("shm_prefs", Context.MODE_PRIVATE)
        val baseUrl = prefs.getString("api_base_url", null) ?: return
        val jwt = prefs.getString("jwt_token", null) ?: return
        Thread {
            runCatching { ShmApiClient(baseUrl, jwt).registerDeviceToken(token) }
                .onFailure { Log.w("SHM-FCM", "Token refresh registration failed: ${it.message}") }
        }.start()
    }

    override fun onMessageReceived(message: RemoteMessage) {
        super.onMessageReceived(message)
        val parsed = ShmPayloadParser.parsePushData(message.data, message.notification != null)
        if (parsed.isSilent) {
            // Best-effort silent data push: update local sync timestamp without showing a banner
            getSharedPreferences("shm_prefs", Context.MODE_PRIVATE)
                .edit()
                .putLong("last_silent_sync_ms", System.currentTimeMillis())
                .apply()
            return
        }

        val title = message.notification?.title ?: "SHM Incident Alert"
        val body = message.notification?.body ?: "An incident requires attention."
        showNotification(title, body)
    }

    private fun showNotification(title: String, body: String) {
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val channelId = "shm_incidents"
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            manager.createNotificationChannel(
                NotificationChannel(channelId, "Incident Alerts", NotificationManager.IMPORTANCE_HIGH),
            )
        }
        val notif = NotificationCompat.Builder(this, channelId)
            .setSmallIcon(android.R.drawable.ic_dialog_alert)
            .setContentTitle(title)
            .setContentText(body)
            .setAutoCancel(true)
            .build()
        manager.notify(System.currentTimeMillis().toInt(), notif)
    }
}
