package com.shm.responder

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

class SecureSessionStore(context: Context) {

    private val prefs = context.getSharedPreferences("shm_secure_prefs", Context.MODE_PRIVATE)

    private fun getOrCreateKey(): SecretKey {
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        val existing = ks.getKey(KEY_ALIAS, null) as? SecretKey
        if (existing != null) return existing

        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        generator.init(
            KeyGenParameterSpec.Builder(
                KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build(),
        )
        return generator.generateKey()
    }

    private fun encrypt(plain: String): String {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey())
        val iv = cipher.iv
        val encrypted = cipher.doFinal(plain.toByteArray(Charsets.UTF_8))
        val combined = ByteArray(iv.size + encrypted.size)
        System.arraycopy(iv, 0, combined, 0, iv.size)
        System.arraycopy(encrypted, 0, combined, iv.size, encrypted.size)
        return Base64.encodeToString(combined, Base64.NO_WRAP)
    }

    private fun decrypt(encoded: String?): String? {
        if (encoded.isNullOrBlank()) return null
        return runCatching {
            val combined = Base64.decode(encoded, Base64.NO_WRAP)
            if (combined.size <= 12) return null
            val iv = combined.copyOfRange(0, 12)
            val data = combined.copyOfRange(12, combined.size)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, getOrCreateKey(), GCMParameterSpec(128, iv))
            String(cipher.doFinal(data), Charsets.UTF_8)
        }.getOrNull()
    }

    fun saveAuthSession(
        idToken: String,
        refreshToken: String?,
        expiresInSeconds: Int,
        email: String,
        displayName: String,
        userId: String,
    ) {
        val expiresAtMs = System.currentTimeMillis() + (expiresInSeconds * 1000L)
        val editor = prefs.edit()
            .putString(KEY_ID_TOKEN, encrypt(idToken))
            .putLong(KEY_EXPIRES_AT, expiresAtMs)
            .putString(KEY_EMAIL, email)
            .putString(KEY_NAME, displayName)
            .putString(KEY_USER_ID, userId)
        if (!refreshToken.isNullOrBlank()) {
            editor.putString(KEY_REFRESH_TOKEN, encrypt(refreshToken))
        }
        editor.apply()
    }

    fun getIdToken(): String? = decrypt(prefs.getString(KEY_ID_TOKEN, null))

    fun getRefreshToken(): String? = decrypt(prefs.getString(KEY_REFRESH_TOKEN, null))

    fun isIdTokenExpiringSoon(): Boolean {
        val expiresAt = prefs.getLong(KEY_EXPIRES_AT, 0L)
        return expiresAt == 0L || System.currentTimeMillis() >= (expiresAt - 60_000L)
    }

    fun getUserEmail(): String = prefs.getString(KEY_EMAIL, "") ?: ""

    fun getUserName(): String = prefs.getString(KEY_NAME, "") ?: ""

    fun getUserId(): String = prefs.getString(KEY_USER_ID, "") ?: ""

    fun hasSession(): Boolean = !getIdToken().isNullOrBlank() || !getRefreshToken().isNullOrBlank()

    fun saveWorkspace(workspaceId: String, name: String, role: String) {
        prefs.edit()
            .putString(KEY_WS_ID, workspaceId)
            .putString(KEY_WS_NAME, name)
            .putString(KEY_WS_ROLE, role)
            .apply()
    }

    fun getWorkspaceId(): String? = prefs.getString(KEY_WS_ID, null)

    fun getWorkspaceName(): String = prefs.getString(KEY_WS_NAME, "No workspace") ?: "No workspace"

    fun getWorkspaceRole(): String = prefs.getString(KEY_WS_ROLE, "viewer") ?: "viewer"

    fun saveRegisteredFcm(token: String, userId: String) {
        prefs.edit()
            .putString(KEY_FCM_TOKEN, token)
            .putString(KEY_FCM_USER_ID, userId)
            .putLong(KEY_FCM_TIME, System.currentTimeMillis())
            .apply()
    }

    fun isFcmAlreadyRegistered(token: String, userId: String): Boolean {
        return prefs.getString(KEY_FCM_TOKEN, null) == token &&
            prefs.getString(KEY_FCM_USER_ID, null) == userId &&
            prefs.getLong(KEY_FCM_TIME, 0L) > 0L
    }

    fun getFcmStatusSummary(): String {
        val ts = prefs.getLong(KEY_FCM_TIME, 0L)
        return if (ts > 0L) "Active (registered with AWS SNS & FCM)" else "Pending registration"
    }

    fun clearAll() {
        prefs.edit().clear().apply()
    }

    companion object {
        private const val KEY_ALIAS = "shm_responder_session_aes"
        private const val KEY_ID_TOKEN = "enc_id_token"
        private const val KEY_REFRESH_TOKEN = "enc_refresh_token"
        private const val KEY_EXPIRES_AT = "id_token_expires_at"
        private const val KEY_EMAIL = "user_email"
        private const val KEY_NAME = "user_name"
        private const val KEY_USER_ID = "user_id"
        private const val KEY_WS_ID = "workspace_id"
        private const val KEY_WS_NAME = "workspace_name"
        private const val KEY_WS_ROLE = "workspace_role"
        private const val KEY_FCM_TOKEN = "last_fcm_token"
        private const val KEY_FCM_USER_ID = "last_fcm_user_id"
        private const val KEY_FCM_TIME = "last_fcm_registered_at"
    }
}
