package com.shm.responder

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ShmPayloadParserTest {

    @Test
    fun parsesSilentPushWhenMonitorStatusChangedHasNoNotificationBlock() {
        val payload = ShmPayloadParser.parsePushData(
            mapOf(
                "notificationId" to "n-1",
                "workspaceId" to "ws-1",
                "type" to "MONITOR_STATUS_CHANGED",
                "incidentId" to "",
            ),
            hasNotificationBlock = false,
        )
        assertTrue(payload.isSilent)
        assertEquals("ws-1", payload.workspaceId)
    }

    @Test
    fun parsesVisibleIncidentAlert() {
        val payload = ShmPayloadParser.parsePushData(
            mapOf(
                "notificationId" to "n-2",
                "workspaceId" to "ws-1",
                "type" to "INCIDENT_CREATED",
                "incidentId" to "inc-1",
            ),
            hasNotificationBlock = true,
        )
        assertFalse(payload.isSilent)
        assertEquals("inc-1", payload.incidentId)
    }

    @Test
    fun parsesWorkspacesAndRole() {
        val raw = """{"workspaces":[{"workspace_id":"ws-1","name":"Prod","slug":"prod","role":"owner","status_page_enabled":true}]}"""
        val list = ShmPayloadParser.parseWorkspacesJson(raw)
        assertEquals(1, list.size)
        assertEquals("Prod", list[0].name)
        assertEquals("owner", list[0].role)
        assertTrue(list[0].statusPageEnabled)
    }

    @Test
    fun parsesMonitorsAndNotifications() {
        val monRaw = """{"monitors":[{"monitor_id":"m-1","service_id":"s-1","service_name":"API","name":"Health","url":"https://example.com","http_method":"GET","monitor_status":"active","last_status":"up","interval_seconds":60}]}"""
        val mons = ShmPayloadParser.parseMonitorsJson(monRaw)
        assertEquals(1, mons.size)
        assertEquals("up", mons[0].lastStatus)

        val notifRaw = """{"notifications":[{"notification_id":"n-1","workspace_id":"ws-1","type":"INCIDENT_CREATED","title":"Alert","body":"Down","metadata":{"incidentId":"inc-9"},"read_at":null,"created_at":"2026-12-01T10:00:00Z"}]}"""
        val notifs = ShmPayloadParser.parseNotificationsJson(notifRaw)
        assertEquals(1, notifs.size)
        assertEquals("inc-9", notifs[0].incidentId)
    }
}
