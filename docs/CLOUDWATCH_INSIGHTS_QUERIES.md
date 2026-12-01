# CloudWatch Logs Insights Queries (`SHM-Operations`)

All Lambda handlers emit structured JSON logs with `correlationId`, `workspaceId`, `userId`, `level`, and `message` (redacting `Authorization`, `ticket`, `token`, `password`, and `queryStringParameters`).

## 1. End-to-End Request / Failure Trace by `correlationId`
```sql
fields @timestamp, @logStream, level, message, workspaceId, monitorId, incidentId, errorName, errorMessage
| filter correlationId = "<CORRELATION_ID>"
| sort @timestamp asc
| limit 100
```

## 2. Health-Check Probe Failures & SSRF Blocks
```sql
fields @timestamp, monitorId, workspaceId, failureReason, errorMessage
| filter message like /SSRF_BLOCKED|Health check worker failed|Health check dispatch/
| sort @timestamp desc
| limit 50
```

## 3. Outbox, Delivery Outbox & Channel Failures
```sql
fields @timestamp, message, eventId, deliveryId, channel, errorMessage
| filter level = "ERROR" and message like /Outbox|Notification persister|Broadcaster|Email sender|Push sender/
| sort @timestamp desc
| limit 50
```

## 4. WebSocket Auth Denials & Stale `410` Cleanup
```sql
fields @timestamp, level, message, userId, errorMessage
| filter message like /WebSocket|WS notification/
| sort @timestamp desc
| limit 50
```

## 5. Report Generation & Schedule Sweep Recovery
```sql
fields @timestamp, level, message, reportId, claimedSchedules, enqueued, paused, errorMessage
| filter message like /Report|Schedule SQS/
| sort @timestamp desc
| limit 50
```
