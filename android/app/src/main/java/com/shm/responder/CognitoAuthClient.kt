package com.shm.responder

import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.URL

data class CognitoAuthResult(
    val idToken: String,
    val refreshToken: String?,
    val expiresIn: Int,
    val userId: String,
    val email: String,
    val displayName: String,
)

class CognitoAuthClient(
    private val region: String = BuildConfig.COGNITO_REGION,
    private val clientId: String = BuildConfig.COGNITO_CLIENT_ID,
) {
    private val endpoint = "https://cognito-idp.$region.amazonaws.com/"

    private fun postCognito(target: String, payload: JSONObject): JSONObject {
        val conn = (URL(endpoint).openConnection() as HttpURLConnection).apply {
            requestMethod = "POST"
            connectTimeout = 15_000
            readTimeout = 20_000
            doOutput = true
            setRequestProperty("Content-Type", "application/x-amz-json-1.1")
            setRequestProperty("X-Amz-Target", "AWSCognitoIdentityProviderService.$target")
        }
        OutputStreamWriter(conn.outputStream, Charsets.UTF_8).use { it.write(payload.toString()) }
        val code = conn.responseCode
        val stream = if (code in 200..299) conn.inputStream else conn.errorStream
        val raw = stream?.bufferedReader()?.readText().orEmpty()
        val json = runCatching { JSONObject(raw) }.getOrElse { JSONObject() }
        if (code !in 200..299) {
            val msg = json.optString("message").ifBlank { "Authentication failed (HTTP $code)" }
            throw IllegalStateException(msg)
        }
        return json
    }

    fun signIn(email: String, password: String): CognitoAuthResult {
        val body = JSONObject()
            .put("AuthFlow", "USER_PASSWORD_AUTH")
            .put("ClientId", clientId)
            .put(
                "AuthParameters",
                JSONObject()
                    .put("USERNAME", email.trim())
                    .put("PASSWORD", password),
            )
        val res = postCognito("InitiateAuth", body)
        val challenge = res.optString("ChallengeName")
        if (challenge.isNotBlank()) {
            throw IllegalStateException("Unsupported Cognito challenge: $challenge. Please complete it on the web app.")
        }
        val auth = res.getJSONObject("AuthenticationResult")
        val idToken = auth.getString("IdToken")
        val refreshToken = auth.optString("RefreshToken").takeIf { it.isNotBlank() }
        val expiresIn = auth.optInt("ExpiresIn", 3600)
        val claims = decodeJwtClaims(idToken)
        return CognitoAuthResult(
            idToken = idToken,
            refreshToken = refreshToken,
            expiresIn = expiresIn,
            userId = claims.optString("sub"),
            email = claims.optString("email", email.trim().lowercase()),
            displayName = claims.optString("name").ifBlank { email.trim().substringBefore('@') },
        )
    }

    fun refreshSession(refreshToken: String): CognitoAuthResult {
        val body = JSONObject()
            .put("AuthFlow", "REFRESH_TOKEN_AUTH")
            .put("ClientId", clientId)
            .put(
                "AuthParameters",
                JSONObject().put("REFRESH_TOKEN", refreshToken),
            )
        val res = postCognito("InitiateAuth", body)
        val auth = res.getJSONObject("AuthenticationResult")
        val idToken = auth.getString("IdToken")
        val expiresIn = auth.optInt("ExpiresIn", 3600)
        val claims = decodeJwtClaims(idToken)
        return CognitoAuthResult(
            idToken = idToken,
            refreshToken = refreshToken,
            expiresIn = expiresIn,
            userId = claims.optString("sub"),
            email = claims.optString("email"),
            displayName = claims.optString("name").ifBlank { claims.optString("email").substringBefore('@') },
        )
    }

    fun signUp(email: String, password: String, name: String) {
        val attrs = JSONArray()
            .put(JSONObject().put("Name", "email").put("Value", email.trim()))
            .put(JSONObject().put("Name", "name").put("Value", name.trim()))
        val body = JSONObject()
            .put("ClientId", clientId)
            .put("Username", email.trim())
            .put("Password", password)
            .put("UserAttributes", attrs)
        postCognito("SignUp", body)
    }

    fun confirmSignUp(email: String, code: String) {
        val body = JSONObject()
            .put("ClientId", clientId)
            .put("Username", email.trim())
            .put("ConfirmationCode", code.trim())
        postCognito("ConfirmSignUp", body)
    }

    companion object {
        fun decodeJwtClaims(jwt: String): JSONObject {
            val parts = jwt.split(".")
            if (parts.size < 2) return JSONObject()
            val payloadBytes = Base64.decode(parts[1], Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP)
            return JSONObject(String(payloadBytes, Charsets.UTF_8))
        }
    }
}
