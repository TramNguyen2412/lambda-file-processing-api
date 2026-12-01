package com.shm.responder

import org.json.JSONObject
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.URL

data class IncidentSummary(
    val incidentId: String,
    val title: String,
    val severity: String,
    val status: String,
    val acknowledged: Boolean,
)

data class PushEventPayload(
    val notificationId: String,
    val workspaceId: String,
    val type: String,
    val incidentId: String,
    val isSilent: Boolean,
)

object ShmPayloadParser {
    fun parsePushData(data: Map<String, String>, hasNotificationBlock: Boolean): PushEventPayload {
        val type = data["type"].orEmpty()
        return PushEventPayload(
            notificationId = data["notificationId"].orEmpty(),
            workspaceId = data["workspaceId"].orEmpty(),
            type = type,
            incidentId = data["incidentId"].orEmpty(),
            isSilent = !hasNotificationBlock && type == "MONITOR_STATUS_CHANGED",
        )
    }

    fun parseIncidentsJson(rawJson: String): List<IncidentSummary> {
        val root = JSONObject(rawJson)
        val arr = root.optJSONArray("incidents") ?: return emptyList()
        val list = mutableListOf<IncidentSummary>()
        for (i in 0 until arr.length()) {
            val obj = arr.getJSONObject(i)
            list.add(
                IncidentSummary(
                    incidentId = obj.getString("incident_id"),
                    title = obj.getString("title"),
                    severity = obj.optString("severity", "sev3"),
                    status = obj.optString("status", "investigating"),
                    acknowledged = !obj.isNull("acknowledged_at"),
                ),
            )
        }
        return list
    }
}

class ShmApiClient(
    private val baseUrl: String,
    private val jwtToken: String,
) {
    private fun request(method: String, path: String, bodyJson: String? = null): String {
        val conn = (URL("${baseUrl.trimEnd('/')}$path").openConnection() as HttpURLConnection).apply {
            requestMethod = method
            connectTimeout = 15_000
            readTimeout = 25_000
            setRequestProperty("Authorization", "Bearer $jwtToken")
            setRequestProperty("Content-Type", "application/json")
        }
        if (bodyJson != null) {
            conn.doOutput = true
            OutputStreamWriter(conn.outputStream, Charsets.UTF_8).use { it.write(bodyJson) }
        }
        val code = conn.responseCode
        val stream = if (code in 200..299) conn.inputStream else conn.errorStream
        val responseBody = stream?.bufferedReader()?.readText().orEmpty()
        if (code !in 200..299) {
            throw IllegalStateException("HTTP $code: $responseBody")
        }
        return responseBody
    }

    fun registerDeviceToken(fcmToken: String) {
        val body = JSONObject().put("token", fcmToken).put("platform", "android").toString()
        request("POST", "/api/devices/register", body)
    }

    fun listOpenIncidents(workspaceId: String): List<IncidentSummary> {
        val raw = request("GET", "/api/workspaces/$workspaceId/incidents")
        return ShmPayloadParser.parseIncidentsJson(raw).filter { it.status != "resolved" }
    }

    fun acknowledgeIncident(workspaceId: String, incidentId: String) {
        request("POST", "/api/workspaces/$workspaceId/incidents/$incidentId/acknowledge", "{}")
    }

    fun resolveIncident(workspaceId: String, incidentId: String) {
        val body = JSONObject().put("status", "resolved").put("message", "Resolved via Android Responder App").toString()
        request("PATCH", "/api/workspaces/$workspaceId/incidents/$incidentId/status", body)
    }
}
