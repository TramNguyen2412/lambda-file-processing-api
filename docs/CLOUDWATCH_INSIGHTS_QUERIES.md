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

## 6. Lambda p50 / p95 Duration by Function
```sql
filter @type = "REPORT"
| stats count() as invocations,
        pct(@duration, 50) as p50_ms,
        pct(@duration, 95) as p95_ms,
        max(@duration) as max_ms
  by @log
| sort p95_ms desc
```

## 7. Cold Start Rate (`Init Duration`)
```sql
filter @type = "REPORT"
| stats count() as total,
        sum(ispresent(@initDuration)) as cold_starts,
        (sum(ispresent(@initDuration)) / count()) * 100 as cold_start_pct,
        avg(@initDuration) as avg_init_ms
  by @log
| sort cold_start_pct desc
```

## 8. Top Slow DB Queries (`Slow DB query`)
```sql
fields @timestamp, @logStream, queryMs, sqlTag
| filter message = "Slow DB query"
| sort queryMs desc
| limit 50
```
