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
}
