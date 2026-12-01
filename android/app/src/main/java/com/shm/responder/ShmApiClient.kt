package com.shm.responder

import org.json.JSONObject
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.URL

data class WorkspaceItem(
    val workspaceId: String,
    val name: String,
    val slug: String,
    val role: String,
    val statusPageEnabled: Boolean,
)

data class MonitorItem(
    val monitorId: String,
    val serviceId: String,
    val serviceName: String,
    val name: String,
    val url: String,
    val httpMethod: String,
    val monitorStatus: String,
    val lastStatus: String,
    val lastCheckedAt: String?,
    val intervalSeconds: Int,
)

data class IncidentSummary(
    val incidentId: String,
    val title: String,
    val severity: String,
    val status: String,
    val acknowledged: Boolean,
    val serviceName: String = "",
    val description: String = "",
    val createdAt: String = "",
    val acknowledgedAt: String? = null,
    val resolvedAt: String? = null,
)

data class IncidentEventItem(
    val eventType: String,
    val message: String,
    val createdAt: String,
    val isPublic: Boolean,
)

data class IncidentCommentItem(
    val authorName: String,
    val body: String,
    val createdAt: String,
)

data class IncidentDetailData(
    val incident: IncidentSummary,
    val events: List<IncidentEventItem>,
    val comments: List<IncidentCommentItem>,
)

data class NotificationItem(
    val notificationId: String,
    val workspaceId: String,
    val type: String,
    val title: String,
    val body: String,
    val incidentId: String?,
    val readAt: String?,
    val createdAt: String,
)

data class PushEventPayload(
    val notificationId: String,
    val workspaceId: String,
    val type: String,
    val incidentId: String,
    val isSilent: Boolean,
)

class UnauthorizedException(message: String) : IllegalStateException(message)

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

    fun parseWorkspacesJson(rawJson: String): List<WorkspaceItem> {
        val arr = JSONObject(rawJson).optJSONArray("workspaces") ?: return emptyList()
        val list = mutableListOf<WorkspaceItem>()
        for (i in 0 until arr.length()) {
            val obj = arr.getJSONObject(i)
            list.add(
                WorkspaceItem(
                    workspaceId = obj.getString("workspace_id"),
                    name = obj.getString("name"),
                    slug = obj.optString("slug", ""),
                    role = obj.optString("role", "viewer"),
                    statusPageEnabled = obj.optBoolean("status_page_enabled", false),
                ),
            )
        }
        return list
    }

    fun parseMonitorsJson(rawJson: String): List<MonitorItem> {
        val arr = JSONObject(rawJson).optJSONArray("monitors") ?: return emptyList()
        val list = mutableListOf<MonitorItem>()
        for (i in 0 until arr.length()) {
            val obj = arr.getJSONObject(i)
            list.add(
                MonitorItem(
                    monitorId = obj.getString("monitor_id"),
                    serviceId = obj.optString("service_id", ""),
                    serviceName = obj.optString("service_name", ""),
                    name = obj.getString("name"),
                    url = obj.optString("url", ""),
                    httpMethod = obj.optString("http_method", "GET"),
                    monitorStatus = obj.optString("monitor_status", "active"),
                    lastStatus = obj.optString("last_status", "unknown"),
                    lastCheckedAt = obj.optString("last_checked_at").takeIf { it.isNotBlank() && it != "null" },
                    intervalSeconds = obj.optInt("interval_seconds", 60),
                ),
            )
        }
        return list
    }

    fun parseIncidentsJson(rawJson: String): List<IncidentSummary> {
        val root = JSONObject(rawJson)
        val arr = root.optJSONArray("incidents") ?: return emptyList()
        val list = mutableListOf<IncidentSummary>()
        for (i in 0 until arr.length()) {
            list.add(parseIncidentObject(arr.getJSONObject(i)))
        }
        return list
    }

    fun parseIncidentObject(obj: JSONObject): IncidentSummary {
        return IncidentSummary(
            incidentId = obj.getString("incident_id"),
            title = obj.getString("title"),
            severity = obj.optString("severity", "sev3"),
            status = obj.optString("status", "investigating"),
            acknowledged = !obj.isNull("acknowledged_at"),
            serviceName = obj.optString("service_name").takeIf { it != "null" }.orEmpty(),
            description = obj.optString("description").takeIf { it != "null" }.orEmpty(),
            createdAt = obj.optString("created_at", ""),
            acknowledgedAt = obj.optString("acknowledged_at").takeIf { it.isNotBlank() && it != "null" },
            resolvedAt = obj.optString("resolved_at").takeIf { it.isNotBlank() && it != "null" },
        )
    }

    fun parseIncidentDetailJson(rawJson: String): IncidentDetailData {
        val root = JSONObject(rawJson)
        val incident = parseIncidentObject(root.getJSONObject("incident"))
        val eventsArr = root.optJSONArray("events")
        val events = mutableListOf<IncidentEventItem>()
        if (eventsArr != null) {
            for (i in 0 until eventsArr.length()) {
                val e = eventsArr.getJSONObject(i)
                events.add(
                    IncidentEventItem(
                        eventType = e.optString("event_type", "EVENT"),
                        message = e.optString("message", ""),
                        createdAt = e.optString("created_at", ""),
                        isPublic = e.optBoolean("is_public", false),
                    ),
                )
            }
        }
        val commentsArr = root.optJSONArray("comments")
        val comments = mutableListOf<IncidentCommentItem>()
        if (commentsArr != null) {
            for (i in 0 until commentsArr.length()) {
                val c = commentsArr.getJSONObject(i)
                comments.add(
                    IncidentCommentItem(
                        authorName = c.optString("author_name").ifBlank { c.optString("author_email", "Member") },
                        body = c.optString("body", ""),
                        createdAt = c.optString("created_at", ""),
                    ),
                )
            }
        }
        return IncidentDetailData(incident = incident, events = events, comments = comments)
    }

    fun parseNotificationsJson(rawJson: String): List<NotificationItem> {
        val arr = JSONObject(rawJson).optJSONArray("notifications") ?: return emptyList()
        val list = mutableListOf<NotificationItem>()
        for (i in 0 until arr.length()) {
            val n = arr.getJSONObject(i)
            val meta = n.optJSONObject("metadata")
            val incidentId = meta?.optString("incidentId")?.takeIf { it.isNotBlank() && it != "null" }
            list.add(
                NotificationItem(
                    notificationId = n.getString("notification_id"),
                    workspaceId = n.optString("workspace_id", ""),
                    type = n.optString("type", ""),
                    title = n.optString("title", "Notification"),
                    body = n.optString("body", ""),
                    incidentId = incidentId,
                    readAt = n.optString("read_at").takeIf { it.isNotBlank() && it != "null" },
                    createdAt = n.optString("created_at", ""),
                ),
            )
        }
        return list
    }
}

class ShmApiClient(
    private val baseUrl: String = BuildConfig.API_BASE_URL,
    private val tokenProvider: () -> String,
    private val refreshTokenFn: (() -> String?)? = null,
) {
    constructor(baseUrl: String, jwtToken: String) : this(
        baseUrl = baseUrl,
        tokenProvider = { jwtToken },
        refreshTokenFn = null,
    )

    private fun executeOnce(method: String, path: String, bodyJson: String?, token: String): Pair<Int, String> {
        val conn = (URL("${baseUrl.trimEnd('/')}$path").openConnection() as HttpURLConnection).apply {
            requestMethod = method
            connectTimeout = 15_000
            readTimeout = 30_000
            setRequestProperty("Authorization", "Bearer $token")
            setRequestProperty("Content-Type", "application/json")
        }
        if (bodyJson != null) {
            conn.doOutput = true
            OutputStreamWriter(conn.outputStream, Charsets.UTF_8).use { it.write(bodyJson) }
        }
        val code = conn.responseCode
        val stream = if (code in 200..299) conn.inputStream else conn.errorStream
        val responseBody = stream?.bufferedReader()?.readText().orEmpty()
        return code to responseBody
    }

    private fun request(method: String, path: String, bodyJson: String? = null): String {
        var token = tokenProvider()
        var (code, responseBody) = executeOnce(method, path, bodyJson, token)
        if (code == 401 && refreshTokenFn != null) {
            val fresh = refreshTokenFn.invoke()
            if (!fresh.isNullOrBlank()) {
                token = fresh
                val retried = executeOnce(method, path, bodyJson, token)
                code = retried.first
                responseBody = retried.second
            }
        }
        if ((code == 503 || code == 504)) {
            // Brief retry for Aurora Serverless v2 cold-resume from 0 ACU
            Thread.sleep(3000)
            val retried = executeOnce(method, path, bodyJson, token)
            code = retried.first
            responseBody = retried.second
        }
        if (code == 401) {
            throw UnauthorizedException("Session expired. Please sign in again.")
        }
        if (code !in 200..299) {
            val apiMsg = runCatching {
                JSONObject(responseBody).optJSONObject("error")?.optString("message")
            }.getOrNull()
            throw IllegalStateException(apiMsg?.takeIf { it.isNotBlank() } ?: "HTTP $code")
        }
        return responseBody
    }

    fun registerDeviceToken(fcmToken: String) {
        val body = JSONObject().put("token", fcmToken).put("platform", "android").toString()
        request("POST", "/api/devices/register", body)
    }

    fun listWorkspaces(): List<WorkspaceItem> {
        return ShmPayloadParser.parseWorkspacesJson(request("GET", "/api/workspaces"))
    }

    fun createWorkspace(name: String, slug: String): WorkspaceItem {
        val body = JSONObject().put("name", name).put("slug", slug).toString()
        val raw = request("POST", "/api/workspaces", body)
        val obj = JSONObject(raw).getJSONObject("workspace")
        return WorkspaceItem(
            workspaceId = obj.getString("workspace_id"),
            name = obj.getString("name"),
            slug = obj.optString("slug", slug),
            role = "owner",
            statusPageEnabled = obj.optBoolean("status_page_enabled", false),
        )
    }

    fun listMonitors(workspaceId: String): List<MonitorItem> {
        return ShmPayloadParser.parseMonitorsJson(request("GET", "/api/workspaces/$workspaceId/monitors"))
    }

    fun listIncidents(workspaceId: String): List<IncidentSummary> {
        return ShmPayloadParser.parseIncidentsJson(request("GET", "/api/workspaces/$workspaceId/incidents"))
    }

    fun listOpenIncidents(workspaceId: String): List<IncidentSummary> {
        return listIncidents(workspaceId).filter { it.status != "resolved" }
    }

    fun getIncidentDetail(workspaceId: String, incidentId: String): IncidentDetailData {
        return ShmPayloadParser.parseIncidentDetailJson(request("GET", "/api/workspaces/$workspaceId/incidents/$incidentId"))
    }

    fun acknowledgeIncident(workspaceId: String, incidentId: String) {
        request("POST", "/api/workspaces/$workspaceId/incidents/$incidentId/acknowledge", "{}")
    }

    fun resolveIncident(workspaceId: String, incidentId: String, message: String = "Resolved via Android Responder App") {
        val body = JSONObject().put("status", "resolved").put("message", message).toString()
        request("PATCH", "/api/workspaces/$workspaceId/incidents/$incidentId/status", body)
    }

    fun addIncidentComment(workspaceId: String, incidentId: String, commentBody: String) {
        val body = JSONObject().put("body", commentBody).toString()
        request("POST", "/api/workspaces/$workspaceId/incidents/$incidentId/comments", body)
    }

    fun listNotifications(): List<NotificationItem> {
        return ShmPayloadParser.parseNotificationsJson(request("GET", "/api/notifications"))
    }

    fun markNotificationRead(notificationId: String) {
        request("POST", "/api/notifications/$notificationId/read", "{}")
    }
}
