# Final Technical Audit — Service Health & Incident Management Platform

> **Reviewer Role:** Senior AWS Serverless Architect & Security Reviewer  
> **Scope:** Independent, code-level & IaC audit of Phases A–E before first AWS deployment (`ap-southeast-2`)  
> **Audit Date:** 2026-11-30  
> **Final Deployment Readiness:** **READY WITH CONDITIONS** *(Post-Audit Remediation completed: CRITICAL-1, CRITICAL-2, HIGH-1, MEDIUM-1, MEDIUM-2, MEDIUM-3, and LOW-1 resolved; live AWS integration remains pending deployment approval)*

---

## 1. Executive Summary

The **Service Health & Incident Management Platform** has a coherent, well-structured serverless architecture across 3 SAM/CloudFormation stacks ([template-network.yaml](file:///d:/Projects/lambda-file-processing-api/template-network.yaml), [template-database.yaml](file:///d:/Projects/lambda-file-processing-api/template-database.yaml), [template.yaml](file:///d:/Projects/lambda-file-processing-api/template.yaml)), 4 SQL migrations (`sql/shm/001`–`004`), 25 TypeScript Lambda functions, a React 18 + Vite frontend (`frontend/`), and a minimal Kotlin Android responder app (`android/`), while preserving Legacy Phase 1–6 (`src/`, `infra/`) intact.

Local unit tests (`20/20` PASS), frontend production build (`vite build`), legacy `tsc --noEmit`, `sam validate --lint`, and `sam build` all pass. However, **passing local mocked tests does not prove AWS deployment or runtime readiness**:

- **2 CRITICAL blockers** prevent clean CloudFormation deployment of `template-database.yaml`:
  1. `AuroraCluster` resolves `{{resolve:secretsmanager:shm/dev/db-credentials:...}}` without `DependsOn: DBCredentialsSecret` (race condition on initial stack creation) and hardcodes `dev`.
  2. `AuroraEngineVersion` has not yet been verified against `ap-southeast-2` (`aws rds describe-db-engine-versions`) for `MinCapacity: 0` + `SecondsUntilAutoPause: 300`.
- **1 HIGH security finding** exists in `incidentApi.ts` (`POST /api/workspaces/{workspaceId}/incidents`), where `serviceId` and `monitorIds` are not checked for ownership by `workspaceId`.
- **Additional MEDIUM/LOW operational findings** cover total VPC Lambda connection budget (`214+` theoretical connections vs 0.5 ACU `max_connections`), missing SES bounce SNS wiring in IaC, missing Android Gradle wrapper/build verification, and `checked_at` CSV date formatting.

---

## 2. Architecture & End-to-End Flow Audit

### Verified Flows & Source Mapping

| # | Scenario | Verified Code & IaC Path | Status |
|---|---|---|---|
| 1 | **Create workspace, service & monitor** | `App.tsx` → `POST /api/workspaces` (`workspaceApi.ts` `createWorkspaceHandler`: 1 ACID TX inserting `workspaces` + `workspace_members('owner')`) → `POST /api/workspaces/{id}/services` & `.../monitors` (`monitorApi.ts`: `hasMinimumRole('admin')`, `validateMonitorUrl` SSRF check, 50-monitor quota, composite FK `(workspace_id, service_id)`). | **Verified (Code)** |
| 2 | **Scheduler dispatches health check** | `ScheduleV2 rate(1m)` → `healthCheckDispatcher.ts`: `FOR UPDATE SKIP LOCKED` claims due monitors, sets `in_flight = TRUE`, `dispatch_lease_token`, `next_check_at`, calls `sqs.sendMessageBatch` (`shm-health-check-queue`), compensates failed batch entries. | **Verified (Code)** |
| 3 | **Unhealthy service → Auto-incident** | `healthCheckWorker.ts`: verifies `dispatch_lease_token`, calls `probeHttpEndpoint` (SSRF + IP pin + 64 KB cap + `<=15s`), checks `maintenance_windows`, writes `health_check_results`, increments `consecutive_failures`, inserts `incidents` (`ON CONFLICT DO NOTHING` on `idx_incidents_open_monitor`), `incident_monitors`, `incident_events('CREATED')`, `outbox('INCIDENT_CREATED')`. | **Verified (Code)** |
| 4 | **Acknowledge, assign, escalate, resolve** | `incidentApi.ts`: `POST .../acknowledge`, `POST .../assign`, `PATCH .../status` (terminal `resolved` → `409`); `maintenance.ts` (`ScheduleV2 rate(5m)`): escalates unacked incidents skipping active `suppress_alerts = TRUE` maintenance windows, writes `outbox('INCIDENT_ESCALATED')`. | **Verified (Code)** *(see HIGH-1 on `POST /incidents`)* |
| 5 | **Multi-channel notifications (WS, SES, FCM)** | `outboxPublisher.ts` (`rate(1m)`) → SNS `DomainEventsTopic` → `notificationPersister.ts` (`notifications` + `notification_deliveries` in 1 TX + fast-path SQS) → `wsBroadcaster.ts` (`410` cleanup), `emailSender.ts` (`email_bounced` guard), `pushSender.ts` (`UNREGISTERED` token deactivation). | **Verified (Code)** *(Live AWS UNVERIFIED)* |
| 6 | **Public Status Page** | CloudFront `/api/*` → `HttpApi` (`RouteSettings` `10 req/s`, no JWT) → `statusPageApi.ts`: `404` if `status_page_enabled = FALSE`, returns only `services/incidents/incident_events/maintenance_windows WHERE is_public = TRUE`, `Cache-Control: public, max-age=15`. | **Verified (Code)** |
| 7 | **Reliability report & download** | `reportApi.ts` (`POST .../reports` + `enqueued_at` dual-write recovery) → `ReportQueue` (`VisibilityTimeout: 720s`) → `reportGenerator.ts` (`Timeout: 120s`, `5m` DB lease, streaming CSV/XLSX to `/tmp`, S3 `ReportsBucket`, 1 TX `completed` + `next_run_at` + `outbox('REPORT_GENERATED')`, `finally` `/tmp` cleanup) → `GET .../download` (5m S3 Presigned `GET`). | **Verified (Code)** |

---

## 3. Security Audit Findings

- **Auth & RBAC (`auth.ts`, `workspaceApi.ts`, `monitorApi.ts`, `incidentApi.ts`, `reportApi.ts`):** Uses Cognito JWT `sub` (`extractAuthUser`), idempotent `ensureUser`, and server-side PostgreSQL `workspace_members` role checks (`owner > admin > responder > viewer`).
- **Cross-Workspace Isolation:**
  - Enforced by composite FKs `(workspace_id, service_id)` on `monitors` and `(workspace_id, monitor_id)` on `health_check_results` (`002_phase_b_monitoring.sql`).
  - **Gap found (HIGH-1):** `incidentApi.ts` `POST /api/workspaces/{workspaceId}/incidents` does not validate that `body.serviceId` or `body.monitorIds` belong to `workspaceId`.
- **SQL Injection:** All SQL queries across `backend/src/` use `$1, $2, ...` parameterized `pg` queries; no string-interpolated user input in SQL.
- **SSRF & DNS Rebinding (`ssrfValidator.ts`):** Blocks non-`http/https`, URL credentials, non-`80/443/8080/8443` ports, private/loopback/IMDS/CGNAT/ULA/IPv4-mapped IPv6 (`::ffff:127.0.0.1`), pins resolved IP on `http/https.request`, preserves TLS `servername`, disables blind redirects, caps body at `64 KB`, timeout `<= 15s`.
- **IAM Least Privilege (`template.yaml`):** All 25 Lambda functions have 25 dedicated `AWS::IAM::Role` resources; zero `Resource: "*"` wildcards.
- **S3, CloudFront, API GW, WebSocket & Logging:**
  - `FrontendBucket` and `ReportsBucket` block all public access and enforce `AES256` encryption.
  - `FrontendResponseHeadersPolicy` enforces HSTS, `X-Frame-Options: DENY`, `nosniff`, `Referrer-Policy`, and CSP.
  - `WebSocketStage` sets `DataTraceEnabled: false`; `ws_tickets` are 30s single-use UUIDs claimed atomically (`UPDATE ... RETURNING user_id`); `wsAuthorizer.ts` passes only `{ userId }`.
  - `logger.ts` recursively redacts sensitive keys and scrubs `Bearer` JWTs and query-string secrets.

---

## 4. Database & Reliability Findings

- **Migrations (`sql/shm/001`–`004`):** Idempotent (`CREATE TABLE/INDEX IF NOT EXISTS`). All public status page columns (`slug`, `status_page_enabled`, `is_public`) and partial indexes (`idx_services_public`, `idx_incidents_public`, `idx_maint_public`) are present.
- **Concurrency & Idempotency:**
  - `idx_incidents_open_monitor` + `ON CONFLICT DO NOTHING` prevents duplicate open auto-incidents.
  - `consumer_processed_events` deduplicates `auditConsumer` and `summaryConsumer`.
  - `notifications` uses `UNIQUE (user_id, source_event_id)` and `notification_deliveries` uses `UNIQUE (notification_id, channel)` + `lease_token`.
  - `report_runs` uses `occurrence_key UNIQUE`, `enqueued_at`, and `5m` DB lease (`< 720s` SQS `VisibilityTimeout`) with `batchItemFailures` NACK on active leases.
- **Connection Budget Risk (MEDIUM-1):** Total reserved concurrency across 20 VPC Lambdas is `107` instances (`× PG_POOL_MAX=2 = 214` connections), plus unreserved `WsAuthorizer`, `WsConnect`, `WsDisconnect`. This exceeds Aurora's ~115 `max_connections` at `0.5 ACU` before scaling.

---

## 5. AWS Infrastructure Findings (`template-*.yaml`)

- **CloudFormation Secret Race (CRITICAL-1):** In `template-database.yaml`, `AuroraCluster` references `{{resolve:secretsmanager:shm/dev/db-credentials:...}}` without `DependsOn: DBCredentialsSecret` and hardcodes `dev`.
- **Unverified Aurora 0 ACU Engine Version (CRITICAL-2):** `AuroraEngineVersion` has no verified `ap-southeast-2` minor version tested yet via `aws rds describe-db-engine-versions`.
- **SES Bounce Subscription Not Wired in IaC (MEDIUM-2):** `SesBounceQueue` and `BounceHandlerFunction` exist, but no `AWS::SES::ConfigurationSet` / SNS topic subscription is wired to `SesBounceQueue` in `template.yaml`.
- **WebSocket Management API & NAT Dependency:** Confirmed `wsBroadcaster` and `healthCheckWorker` run in private subnets with Single-AZ NAT (`EnableNatGateway=true`); `EnableNatGateway=false` is only for lab pauses.

---

## 6. Cost & Operational Readiness

| Component | Type | Estimate / Assumption (`ap-southeast-2`) |
|---|---|---|
| **Single-AZ NAT Gateway** | **Always-on while `EnableNatGateway=true`** | **~$0.064/hr (~$46.72/mo 24/7)** + ~$0.059/GB *(primary cost driver; pause via `EnableNatGateway=false`)* |
| **Aurora Serverless v2 (`0–2 ACU`)** | Usage-based (`SecondsUntilAutoPause: 300`) | **$0 compute** when paused; **~$0.15–$0.20/ACU-hr** active + storage/I/O *(requires verified 0-ACU minor version)* |
| **Secrets Manager (2 secrets)** | Always-on | **~$0.40/secret/mo** (`~$0.80/mo`) |
| **Lambda, SQS, SNS, SES, Cognito, S3, CloudFront, EventBridge, CloudWatch** | Usage-based | **Provisional estimate** — depends on account Free Tier / Always Free eligibility; `health-check-dispatcher` + `outbox-publisher` (1m) = ~86,400 invocations/mo combined |
| **CloudWatch Logs & S3 Reports** | Bounded | API GW logs `14d` retention; `ReportsBucket` `30d` lifecycle expiration; `health_check_results` `90d` cleanup |

*(All cost figures are **UNVERIFIED provisional estimates** pending AWS Pricing Calculator and live Billing verification.)*

---

## 7. Testing Coverage & Gaps

- **What IS locally verified (`20/20` unit tests + builds):**
  - `phaseA.test.ts` (3), `phaseB.test.ts` (5), `phaseC.test.ts` (4), `phaseD.test.ts` (4), `phaseE.test.ts` (4) — handler logic, SSRF IP validation, state transitions, lease fencing, two-tier report retries, log redaction, template IAM/timeout static checks.
  - `frontend` Vite production build, legacy `tsc --noEmit`, `sam validate --lint` (3 templates), `sam build` (25 functions + `CommonLayer`).
- **What is UNVERIFIED (Testing Gaps):**
  - **Zero real PostgreSQL integration tests** (all unit tests use in-memory `PoolLike` mocks; SQL syntax, composite FKs, partial indexes, and `PERCENTILE_CONT` have not executed against live Aurora PostgreSQL).
  - **Zero live AWS tests** (Cognito JWT, VPC/NAT routing, Aurora `0 ACU` cold-resume vs `ws-authorizer` 20s + `ws-connect` 10s, WebSocket `@connections`, SES Sandbox/bounce, SNS→FCM push, EventBridge Scheduler, CloudFront OAC + `SpaRewriteFunction`).
  - **Android build & JUnit tests (`android/`)** not executed locally (missing `gradlew` and `google-services.json`).
  - **Large report streaming (`50,000` rows)** not benchmarked in `/tmp`.

---

## 8. Issues Classified by Severity

### CRITICAL
1. **`[CRITICAL-1]` `AuroraCluster` Secret Dynamic Reference Race & Hardcoded `dev`**
   - **Location:** [template-database.yaml](file:///d:/Projects/lambda-file-processing-api/template-database.yaml#L31-L61) (`AuroraCluster`, `DBCredentialsSecret`).
   - **Evidence:** `MasterUsername` / `MasterUserPassword` use `{{resolve:secretsmanager:shm/dev/db-credentials:...}}` with no `DependsOn: DBCredentialsSecret` and hardcoded `dev`.
   - **Impact:** CloudFormation can attempt to create `AuroraCluster` before `DBCredentialsSecret` exists, failing deployment; non-`dev` environments resolve the wrong secret.
   - **Recommended Fix:** Add `DependsOn: DBCredentialsSecret` on `AuroraCluster` and use `ManageMasterUserPassword: true` (or `SecretId` matching `Environment`).
   - **Blocks AWS Deployment?** **Yes.**

2. **`[CRITICAL-2]` Unverified `AuroraEngineVersion` for `0 ACU` Auto-Pause**
   - **Location:** [template-database.yaml](file:///d:/Projects/lambda-file-processing-api/template-database.yaml#L22-L27) (`AuroraEngineVersion` parameter) & lines 57–60 (`MinCapacity: 0`, `SecondsUntilAutoPause: 300`).
   - **Evidence:** `AuroraEngineVersion` has no default and has not been queried via `aws rds describe-db-engine-versions` in `ap-southeast-2` for `0 ACU` support.
   - **Impact:** Supplying an unsupported PostgreSQL 16.x minor version causes `AuroraCluster` creation to fail.
   - **Recommended Fix:** Run `aws rds describe-db-engine-versions --engine aurora-postgresql --region ap-southeast-2` before deploying and pass an explicitly verified `0 ACU`-capable minor version.
   - **Blocks AWS Deployment?** **Yes.**

### HIGH
3. **`[HIGH-1]` Missing Workspace Ownership Check on `serviceId` and `monitorIds` in Manual Incident Creation**
   - **Location:** [incidentApi.ts](file:///d:/Projects/lambda-file-processing-api/backend/src/handlers/incidentApi.ts#L115-L145) (`POST /api/workspaces/{workspaceId}/incidents`) and [003_phase_c_incidents_notifications.sql](file:///d:/Projects/lambda-file-processing-api/sql/shm/003_phase_c_incidents_notifications.sql#L20-L51) (`incidents.service_id`, `incident_monitors.monitor_id`).
   - **Evidence:** `incidentApi.ts` inserts `body.serviceId` and `body.monitorIds` without checking `WHERE workspace_id = $1`, and the SQL FKs are single-column rather than composite `(workspace_id, service_id)` / `(workspace_id, monitor_id)`.
   - **Impact:** A responder in Workspace A can link a `serviceId` or `monitorId` from Workspace B to a Workspace A incident.
   - **Recommended Fix:** Validate `serviceId` and `monitorIds` belong to `workspaceId` in `incidentApi.ts` (and/or add composite FKs).
   - **Blocks AWS Deployment?** **Recommended fix before deploy** (security boundary defect, though CloudFormation itself will deploy).

### MEDIUM
4. **`[MEDIUM-1]` Theoretical VPC Lambda Connection Ceiling (`214+`) Exceeds 0.5 ACU `max_connections` (~115)**
   - **Location:** [template.yaml](file:///d:/Projects/lambda-file-processing-api/template.yaml) (`ReservedConcurrentExecutions` across 20 VPC Lambdas + 3 unreserved WebSocket Lambdas).
   - **Evidence:** Sum of reserved VPC Lambdas = `107 × 2 = 214` connections + uncapped `WsAuthorizer`/`WsConnect`/`WsDisconnect`. Also, reserving `107` concurrent executions fails on new AWS accounts with a `10`–`50` concurrency limit.
   - **Impact:** Connection exhaustion at 0.5 ACU under burst load, or `InvalidParameterValueException` on low-quota AWS accounts.
   - **Recommended Fix:** Verify account Lambda concurrency quota (`aws service-quotas`) and Aurora `SHOW max_connections;`; tighten `ReservedConcurrentExecutions` on low-traffic APIs or set `PG_POOL_MAX=1` on API Lambdas.
   - **Blocks AWS Deployment?** **No** *(conditional on account concurrency quota)*.

5. **`[MEDIUM-2]` SES Bounce/Complaint SNS Topic Not Wired to `SesBounceQueue` in IaC**
   - **Location:** [template.yaml](file:///d:/Projects/lambda-file-processing-api/template.yaml#L1917-L1960) (`SesBounceQueue`, `BounceHandlerFunction`).
   - **Evidence:** `SesBounceQueue` has no `SQS::QueuePolicy` or `SNS::Subscription` from an SES bounce/complaint topic.
   - **Impact:** `email_bounced` flags will not update automatically until an SES notification topic is subscribed to `SesBounceQueue`.
   - **Recommended Fix:** Add an SNS bounce/complaint topic + `QueuePolicy` + `Subscription` (or configure SES identity notifications post-deploy).
   - **Blocks AWS Deployment?** **No.**

6. **`[MEDIUM-3]` Android Companion App Uncompiled & Untested Locally**
   - **Location:** `android/` ([ShmPayloadParserTest.kt](file:///d:/Projects/lambda-file-processing-api/android/app/src/test/java/com/shm/responder/ShmPayloadParserTest.kt)).
   - **Evidence:** Missing `gradlew`/`gradlew.bat` and `google-services.json`; Gradle build has not run.
   - **Impact:** Kotlin compilation or dependency resolution errors may exist.
   - **Recommended Fix:** Initialize Gradle wrapper in `android/` and run `./gradlew test` before Phase C live push testing.
   - **Blocks AWS Deployment?** **No.**

### LOW / INFORMATIONAL
7. **`[LOW-1]` CSV `checked_at` Formatting:** [reliabilityExporter.ts](file:///d:/Projects/lambda-file-processing-api/backend/src/layer/reliabilityExporter.ts#L154) passes `pg` `Date` objects directly to `csvCell(r.checked_at)`, which produces `Date.prototype.toString()` instead of ISO-8601. Format with `.toISOString()` when `instanceof Date`. *(Non-blocking)*
8. **`[INFO-1]` Placeholder `FcmServiceAccountSecret`:** [template-database.yaml](file:///d:/Projects/lambda-file-processing-api/template-database.yaml#L49-L55) initializes `shm/{env}/fcm-service-account` with placeholder JSON; must be populated and SNS Platform Application created (`SnsPlatformAppArn`) before live FCM push. *(Non-blocking)*
9. **`[INFO-2]` Zero Real-PostgreSQL Integration Tests:** All 20 local tests mock `pg`; live Aurora SQL execution is **UNVERIFIED** until Phase A–D SQL migrations are applied to Aurora.

---

## 9. Final Deployment Readiness Assessment (Post-Remediation)

- **Classification:** **READY WITH CONDITIONS**
- **Remediation Status of All 9 Findings:**

| ID | Status | Evidence |
|---|---|---|
| **CRITICAL-1** | **FIXED** | Removed hardcoded `shm/dev/db-credentials` and dynamic-reference race in [template-database.yaml](file:///d:/Projects/lambda-file-processing-api/template-database.yaml); switched `AuroraCluster` to `ManageMasterUserPassword: true` (`MasterUsername: shm_admin`) and exported `!GetAtt AuroraCluster.MasterUserSecret.SecretArn` (no `DependsOn` race; works for any `Environment`). `sam validate --lint` passed. |
| **CRITICAL-2** | **FIXED** | Queried `aws rds describe-db-engine-versions` in `ap-southeast-2` (Account `963348789774`); verified `16.8`, `16.9`, `16.10`, `16.11`, `16.13`, `16.14`, and `16.15` support `ServerlessV2FeaturesSupport.MinCapacity: 0.0`. Locked `Default: '16.15'` in `template-database.yaml`. |
| **HIGH-1** | **FIXED** | Validated `serviceId` and `monitorIds` workspace ownership inside `withTransaction` in [incidentApi.ts](file:///d:/Projects/lambda-file-processing-api/backend/src/handlers/incidentApi.ts) (`400` on foreign IDs) and added `workspace_id` + composite FK `(workspace_id, monitor_id)` to `incident_monitors` in [003_phase_c_incidents_notifications.sql](file:///d:/Projects/lambda-file-processing-api/sql/shm/003_phase_c_incidents_notifications.sql). Added regression tests in `phaseC.test.ts`. |
| **MEDIUM-1** | **FIXED** | Verified Account `963348789774` quota (`ConcurrentExecutions: 400`, `UnreservedConcurrentExecutions: 400`). Lowered sync HTTP/WS/singleton Lambdas to `PG_POOL_MAX: '1'` and added `ReservedConcurrentExecutions: 5` on `WsAuthorizer`/`WsConnect`/`WsDisconnect`. Max total VPC connections = `79` (`37` sync + `42` workers) across all 23 VPC Lambdas; total reserved = `60/400`. |
| **MEDIUM-2** | **FIXED (IaC)** | Added `SesBounceTopic`, `SesBounceTopicPolicy`, `SesBounceQueuePolicy`, `SesBounceSubscription`, `SesConfigurationSet`, and `SesBounceEventDestination` in `template.yaml`, plus `ConfigurationSetName` in `invitationHandler.ts` and `emailSender.ts`. *(Live SES bounce delivery remains **UNVERIFIED** until deployed.)* |
| **MEDIUM-3** | **FIXED** | Generated Gradle 8.9 wrapper in `android/` and ran `android\gradlew.bat -p android test` (`BUILD SUCCESSFUL`: `:app:compileDebugKotlin`, `:app:compileReleaseKotlin`, `:app:testDebugUnitTest`, `:app:testReleaseUnitTest`). *(`google-services.json` intentionally omitted until Firebase project setup.)* |
| **LOW-1** | **FIXED** | Formatted `checked_at` as ISO-8601 (`toIsoString`) in [reliabilityExporter.ts](file:///d:/Projects/lambda-file-processing-api/backend/src/layer/reliabilityExporter.ts) and added `Date` regression assertion in `phaseD.test.ts`. |
| **INFO-1** | **UNVERIFIED (External Prereq)** | `FcmServiceAccountSecret` remains a placeholder until Firebase credentials and SNS Platform Application ARN (`SnsPlatformAppArn`) are configured during Phase C AWS setup. |
| **INFO-2** | **UNVERIFIED (Pending Deploy)** | Live Aurora PostgreSQL SQL execution and end-to-end AWS integration tests remain pending approved AWS deployment. |

---

## 10. Prioritized Recommended Fixes (Not Implemented)

1. **[CRITICAL-1]** Fix `template-database.yaml`: add `DependsOn: DBCredentialsSecret` on `AuroraCluster` and remove hardcoded `dev` in the secret dynamic reference (or use `ManageMasterUserPassword: true`).
2. **[CRITICAL-2]** Query `aws rds describe-db-engine-versions --engine aurora-postgresql --region ap-southeast-2` to lock a verified `0 ACU`-capable PostgreSQL 16.x `AuroraEngineVersion`.
3. **[HIGH-1]** Validate `serviceId` and `monitorIds` belong to `workspaceId` in `incidentApi.ts` `POST /api/workspaces/{workspaceId}/incidents`.
4. **[MEDIUM-1]** Check AWS account Lambda concurrency quota and tune `ReservedConcurrentExecutions` / `PG_POOL_MAX` before deploying `template.yaml`.
5. **[MEDIUM-2]** Wire SES bounce/complaint SNS topic → `SesBounceQueue` in `template.yaml`.
6. **[MEDIUM-3 & LOW-1]** Initialize Android Gradle wrapper to run `./gradlew test`, and format `checked_at` as ISO-8601 in `reliabilityExporter.ts`.
