package com.shm.responder

import android.content.Context
import android.util.Log
import com.google.firebase.messaging.FirebaseMessaging

class AppSessionManager(context: Context) {

    private val appContext = context.applicationContext
    val store = SecureSessionStore(appContext)
    val cognito = CognitoAuthClient()

    @Synchronized
    fun getValidIdToken(): String {
        val current = store.getIdToken()
        if (!current.isNullOrBlank() && !store.isIdTokenExpiringSoon()) {
            return current
        }
        val refresh = store.getRefreshToken()
            ?: return current ?: throw UnauthorizedException("Session expired. Please sign in again.")
        val refreshed = cognito.refreshSession(refresh)
        store.saveAuthSession(
            idToken = refreshed.idToken,
            refreshToken = refreshed.refreshToken,
            expiresInSeconds = refreshed.expiresIn,
            email = refreshed.email.ifBlank { store.getUserEmail() },
            displayName = refreshed.displayName.ifBlank { store.getUserName() },
            userId = refreshed.userId.ifBlank { store.getUserId() },
        )
        return refreshed.idToken
    }

    @Synchronized
    fun forceRefreshIdToken(): String? {
        val refresh = store.getRefreshToken() ?: return null
        return runCatching {
            val refreshed = cognito.refreshSession(refresh)
            store.saveAuthSession(
                idToken = refreshed.idToken,
                refreshToken = refreshed.refreshToken,
                expiresInSeconds = refreshed.expiresIn,
                email = refreshed.email.ifBlank { store.getUserEmail() },
                displayName = refreshed.displayName.ifBlank { store.getUserName() },
                userId = refreshed.userId.ifBlank { store.getUserId() },
            )
            refreshed.idToken
        }.getOrNull()
    }

    fun apiClient(): ShmApiClient {
        return ShmApiClient(
            baseUrl = BuildConfig.API_BASE_URL,
            tokenProvider = { getValidIdToken() },
            refreshTokenFn = { forceRefreshIdToken() },
        )
    }

    fun ensureFcmRegistered(force: Boolean = false, onDone: ((Boolean, String?) -> Unit)? = null) {
        if (!store.hasSession()) {
            onDone?.invoke(false, "Not signed in")
            return
        }
        FirebaseMessaging.getInstance().token
            .addOnSuccessListener { fcmToken ->
                val userId = store.getUserId()
                if (!force && userId.isNotBlank() && store.isFcmAlreadyRegistered(fcmToken, userId)) {
                    onDone?.invoke(true, null)
                    return@addOnSuccessListener
                }
                Thread {
                    runCatching {
                        apiClient().registerDeviceToken(fcmToken)
                        if (userId.isNotBlank()) {
                            store.saveRegisteredFcm(fcmToken, userId)
                        }
                    }.onSuccess {
                        onDone?.invoke(true, null)
                    }.onFailure { err ->
                        Log.w("SHM-FCM", "Auto device registration failed: ${err.message}")
                        onDone?.invoke(false, err.message)
                    }
                }.start()
            }
            .addOnFailureListener { err ->
                Log.w("SHM-FCM", "Failed to fetch FCM token: ${err.message}")
                onDone?.invoke(false, err.message)
            }
    }

    fun canRespondInWorkspace(): Boolean {
        return when (store.getWorkspaceRole().lowercase()) {
            "owner", "admin", "responder" -> true
            else -> false
        }
    }

    fun signOut() {
        store.clearAll()
    }
}
