# Service Health & Incident Management Platform (SHM)

A multi-tenant, serverless **Service Health & Incident Management Platform** built on AWS (`ap-southeast-2`) with a React + TypeScript web application, 25 AWS Lambda functions, Amazon Aurora PostgreSQL Serverless v2, real-time WebSocket updates, automated reliability reporting, and an Android responder companion app integrated with Firebase Cloud Messaging (FCM) via Amazon SNS.

---

## Project Overview

SHM enables engineering teams to organize services into isolated workspaces, monitor HTTP/HTTPS endpoints on a recurring schedule, detect outages automatically, coordinate incident response with role-based access control (RBAC), publish public status pages, and deliver notifications across WebSocket, email (Amazon SES), and mobile push (SNS → FCM).

### Core User Workflows

1. **Authentication & Workspace Onboarding:** Users sign up and sign in with Amazon Cognito (`UserPool` + JWT), create workspaces (auto-assigned `owner`), and invite teammates via signed tokens and SES email (`admin`, `responder`, `viewer` roles).
2. **Service & Monitor Management:** Admins configure monitored services and HTTP/HTTPS monitors with SSRF protection (blocking private/loopback/IMDS IP ranges and pinning resolved IPs).
3. **Automated Health Checking & Auto-Incident Creation:** EventBridge Scheduler triggers `health-check-dispatcher` every minute to claim due monitors (`FOR UPDATE SKIP LOCKED`) and enqueue checks into SQS. `health-check-worker` probes endpoints, records latency/status into Aurora, and opens an incident automatically upon reaching the failure threshold (unless suppressed by an active maintenance window).
4. **Incident Lifecycle & Escalation:** Responders acknowledge, assign, comment on, post public updates for, and resolve incidents. A 5-minute maintenance scheduler escalates unacknowledged incidents based on escalation policies.
5. **Multi-Channel Notifications:** Domain events are written to a transactional `outbox` table, published every minute to SNS (`DomainEventsTopic`), persisted into `notifications` and `notification_deliveries`, and dispatched via SQS to WebSocket (`wsBroadcaster`), email (`emailSender`), and mobile push (`pushSender`).
6. **Reliability Reports & Public Status Pages:** Users trigger or schedule CSV/XLSX reliability reports generated asynchronously via SQS (`ReportQueue`) and stored in S3 with presigned download URLs. Workspaces with `status_page_enabled = true` expose a public, unauthenticated status endpoint at `/status/:slug`.

---

## Key Features

- **Multi-Tenant Workspaces & RBAC:** Server-side role enforcement (`owner > admin > responder > viewer`) backed by PostgreSQL `workspace_members` and composite foreign keys for cross-workspace isolation.
- **SSRF-Hardened Endpoint Monitoring:** Validates URLs, restricts ports (`80`, `443`, `8080`, `8443`), blocks private/loopback/link-local/CGNAT/ULA IPs, pins the resolved IP on connection, disables blind redirects, caps response bodies at 64 KB, and enforces timeouts ≤ 15s.
- **Incident Management & Escalation:** Full lifecycle (`open` → `acknowledged` → `resolved`), assignment, internal comments, public status updates, and scheduled escalation skipping active `suppress_alerts` maintenance windows.
- **Real-Time WebSocket Delivery:** Short-lived single-use `ws_tickets` (30s TTL) for WebSocket authentication, live notification push via API Gateway WebSocket `@connections`, and automatic cleanup of stale `410 Gone` connections.
- **Async CSV/XLSX Reliability Reporting:** Streaming report generation in `/tmp` with DB lease fencing (`5m` lease inside `720s` SQS visibility timeout), S3 storage (`30d` lifecycle expiration), and 5-minute presigned download URLs.
- **Public Status Pages:** Unauthenticated `/api/public/status/{slug}` endpoint (`10 req/s` throttling, `Cache-Control: public, max-age=15`) surfacing only `is_public = true` services, incidents, and maintenance windows.
- **Android Responder Companion (`com.shm.responder`):** Registers FCM device tokens with the backend (`POST /api/devices/token`), receives high-priority incident push alerts, and lists/acknowledges/resolves workspace incidents.

---

## System Architecture

```mermaid
flowchart TB
    WebUser["Web User (Browser)"]
    AndroidUser["Android Responder App (com.shm.responder)"]
    TargetURL["Monitored HTTP/HTTPS Endpoints"]

    subgraph Edge["Edge & Authentication"]
        CF["Amazon CloudFront (SPA + /api/*)"]
        S3Web["Amazon S3 (FrontendBucket)"]
        Cognito["Amazon Cognito (User Pool + JWT)"]
    end

    subgraph API["API Layer"]
        HttpApi["API Gateway HTTP API v2"]
        WsApi["API Gateway WebSocket API"]
    end

    subgraph Compute["AWS Lambda (25 Functions, Node.js 24, CommonLayer)"]
        ApiLambdas["REST API Lambdas (workspace, monitor, incident, report, notification, statusPage, info, health)"]
        WsLambdas["WebSocket Lambdas (wsAuthorizer, wsConnect, wsDisconnect)"]
        Dispatcher["healthCheckDispatcher (1m)"]
        Worker["healthCheckWorker"]
        Maint["maintenance (5m)"]
        OutboxPub["outboxPublisher (1m)"]
        NotifPersister["notificationPersister"]
        ChannelSenders["Channel Senders (wsBroadcaster, emailSender, pushSender, bounceHandler)"]
        ReportGen["reportGenerator"]
        Consumers["Event Consumers (auditConsumer, summaryConsumer, ticketGenerator)"]
    end

    subgraph Async["Messaging & Scheduling"]
        EB["EventBridge Scheduler"]
        SQS["Amazon SQS + DLQs (HealthCheck, NotifIngest, Ws/Email/PushDelivery, Report, Audit, Summary, SesBounce)"]
        SNS["Amazon SNS (DomainEventsTopic, SesBounceTopic, Platform App shm-android-dev)"]
        SES["Amazon SES (Invitations & Incident Emails)"]
        FCM["Firebase Cloud Messaging (HTTP v1)"]
    end

    subgraph Data["Data & Secrets"]
        Aurora[("Aurora PostgreSQL Serverless v2 (shm-aurora-dev, 0-2 ACU, Private VPC)")]
        S3Reports["Amazon S3 (ReportsBucket)"]
        Secrets["AWS Secrets Manager (DB Secret & shm/dev/fcm-service-account)"]
    end

    WebUser --> CF
    CF --> S3Web
    CF -->|/api/*| HttpApi
    WebUser -->|Sign In / Sign Up| Cognito
    WebUser <-->|WSS| WsApi

    HttpApi -->|JWT Authorizer| ApiLambdas
    WsApi --> WsLambdas

    ApiLambdas --> Aurora
    ApiLambdas --> S3Reports
    ApiLambdas --> SQS
    ApiLambdas --> SNS
    ApiLambdas --> SES

    EB -->|rate 1m / 5m / 15m| Dispatcher
    EB --> OutboxPub
    EB --> Maint
    Dispatcher --> SQS
    SQS --> Worker
    Worker -->|HTTPS via NAT Gateway| TargetURL
    Worker --> Aurora

    OutboxPub --> SNS
    SNS --> SQS
    SQS --> NotifPersister
    NotifPersister --> Aurora
    NotifPersister --> SQS
    SQS --> ChannelSenders
    ChannelSenders -->|ManageConnections| WsApi
    ChannelSenders --> SES
    ChannelSenders --> SNS
    SNS -->|FCM HTTP v1| FCM
    FCM --> AndroidUser
    AndroidUser -->|REST API| HttpApi

    SQS --> ReportGen
    ReportGen --> Aurora
    ReportGen --> S3Reports
    SQS --> Consumers
    Consumers --> Aurora
    Compute --> Secrets
```

---

## AWS Services & Technology Stack

| Layer | Technologies & AWS Services |
|---|---|
| **Frontend** | React 18, TypeScript, Vite, React Router v6, `amazon-cognito-identity-js`, Amazon S3 + CloudFront (OAC + security headers) |
| **Backend** | Node.js 24 (`nodejs24.x`), TypeScript, 25 AWS Lambda functions, shared `CommonLayer`, AWS SAM (`template.yaml`) |
| **API & Auth** | Amazon API Gateway (HTTP API v2 + WebSocket API), Amazon Cognito User Pool |
| **Database** | Amazon Aurora PostgreSQL Serverless v2 (`shm-aurora-dev`, `0–2 ACU`, auto-pause `300s`, private VPC networking) |
| **Messaging & Jobs** | Amazon SQS (+ Dead-Letter Queues), Amazon SNS, Amazon EventBridge Scheduler |
| **Notifications** | Amazon SES (Configuration Set + Bounce/Complaint SNS → SQS), API Gateway WebSocket, SNS Platform Application → Firebase Cloud Messaging (HTTP v1) |
| **Storage & Security** | Amazon S3 (`FrontendBucket`, `ReportsBucket`), AWS Secrets Manager, VPC (2 private subnets, 1 public subnet, Single-AZ NAT Gateway, S3 Gateway Endpoint) |
| **Android** | Kotlin, Android SDK 35 (`minSdk 26`), Firebase Messaging KTX (`24.1.0`), Gradle 8.9 |

---

## Web Application Screenshots

> **Note:** Static screenshot image files are not committed in this repository.

The live web application is accessible at **https://d2fot19x1jnhff.cloudfront.net** and implements the following views in `frontend/src/`:
- **Authentication:** `AuthPage.tsx` (Sign In, Create Account, Email Confirmation)
- **Dashboard:** `DashboardPage.tsx` & `DashboardCharts.tsx` (KPI summary cards, System Overview chart, Monitors donut chart, Recent Incidents, Quick Actions)
- **Workspaces & RBAC:** `WorkspacesPage.tsx` (workspace switcher/creation, team member roles, invitations)
- **Monitors:** `MonitoringPanel.tsx` (services, HTTP/HTTPS monitors, pause/resume, check history, maintenance windows)
- **Incidents:** `IncidentPanel.tsx` (incident creation, acknowledge, assign, resolve, comments, public updates, escalation policies)
- **Reports:** `ReportsPanel.tsx` (on-demand & scheduled CSV/XLSX generation, S3 presigned downloads)
- **Notifications & Settings:** `NotificationCenter.tsx`, `SettingsPage.tsx` (public status page toggle, notification channel preferences, workspace deletion), and `PublicStatusPage.tsx` (`/status/:slug`)

---

## Android Companion Application

- **Directory:** `android/`
- **Application ID / Package Name:** `com.shm.responder` (`android/app/build.gradle.kts`)
- **Min / Target SDK:** `minSdk = 26`, `targetSdk = 35`
- **Firebase & Push Integration:**
  - `ShmFirebaseMessagingService.kt` receives FCM messages and displays high-priority incident notifications, and refreshes tokens via `onNewToken`.
  - `MainActivity.kt` requests `POST_NOTIFICATIONS` permission on Android 13+, retrieves the FCM registration token, registers the device via `POST /api/devices/token` (`ShmApiClient.kt`), and supports viewing/acknowledging/resolving workspace incidents.
  - `android/app/google-services.json` is gitignored and required locally to build Firebase-enabled APKs (`build.gradle.kts` applies `com.google.gms.google-services` when present).

---

## Project Structure

```text
.
├── template-network.yaml                 # Stack 1: VPC, subnets, NAT Gateway, S3 endpoint, security groups
├── template-database.yaml                # Stack 2: DBSubnetGroup & retained FCM Secrets Manager secret
├── template.yaml                         # Stack 3: 25 Lambdas, Cognito, APIs, SQS/SNS, SES, CloudFront, S3
├── package.json                          # Root workspace scripts
├── sql/shm/                              # Idempotent PostgreSQL migrations (001–004)
├── backend/
│   ├── src/handlers/                     # 25 Lambda handlers (APIs, dispatchers, workers, notifiers, WS)
│   ├── src/layer/                        # Shared layer (auth, pgHelper, ssrfValidator, logger, exporter)
│   ├── scripts/prepare-sam.mjs           # SAM build staging script
│   └── tests/                            # Unit test suites (phaseA.test.ts – phaseE.test.ts)
├── frontend/
│   ├── src/pages/                        # AuthPage, DashboardPage, WorkspacesPage, SettingsPage, PublicStatusPage
│   ├── src/components/                   # MonitoringPanel, IncidentPanel, ReportsPanel, NotificationCenter, Charts, Icons
│   ├── src/api/client.ts                 # API client with Cognito JWT & Aurora cold-resume retry
│   └── src/auth/cognito.ts               # Cognito User Pool authentication wrapper
├── android/
│   └── app/src/main/java/com/shm/responder/  # MainActivity, ShmApiClient, ShmFirebaseMessagingService
└── docs/
    ├── DEPLOYMENT_AND_TEARDOWN_RUNBOOK.md    # Staged deploy, Aurora Express VPC migration, & safe teardown
    ├── FINAL_TECHNICAL_AUDIT.md              # Pre-deploy security, DB, IaC, & cost audit
    ├── CLOUDWATCH_INSIGHTS_QUERIES.md        # Log Insights queries for SHM operations
    └── EXPERIMENT_REPORT.md                  # Historical Phase 1–6 Serverless File Processing report
```

---

## Deployment Architecture and Environment

The platform is deployed in **`ap-southeast-2` (Sydney)** on AWS Account `963348789774` using a staged setup documented in [docs/DEPLOYMENT_AND_TEARDOWN_RUNBOOK.md](docs/DEPLOYMENT_AND_TEARDOWN_RUNBOOK.md):

1. **Stack 1 (`shm-network-dev` — `template-network.yaml`):** VPC (`10.0.0.0/16`), 2 private subnets, 1 public subnet, conditional Single-AZ NAT Gateway (`EnableNatGateway=true`), S3 Gateway Endpoint, and `LambdaSecurityGroup` / `AuroraSecurityGroup`.
2. **Stack 2 (`shm-database-dev` — `template-database.yaml`) + Aurora Express (`shm-aurora-dev`):** Provisions `DBSubnetGroup` and retained `shm/dev/fcm-service-account` secret, followed by RDS CLI provisioning of Aurora PostgreSQL Express Configuration transitioned into private VPC networking (`0–2 ACU`, `SecondsUntilAutoPause: 300`, no public internet gateway).
3. **Stack 3 (`service-health-monitor-dev` — `template.yaml`):** Deploys Cognito, HTTP API, WebSocket API, 25 Lambdas + `CommonLayer`, SQS/SNS/SES/EventBridge, `FrontendBucket`, `ReportsBucket`, CloudFront, CloudWatch Dashboard (`SHM-Operations`), and AWS Budget.

### Deployed Endpoints (`dev`)

| Resource | Endpoint / Identifier |
|---|---|
| **Web App (CloudFront SPA + `/api/*`)** | `https://d2fot19x1jnhff.cloudfront.net` |
| **HTTP API (Direct)** | `https://1yr7i7fzsk.execute-api.ap-southeast-2.amazonaws.com` |
| **WebSocket API** | `wss://xxwle5tem9.execute-api.ap-southeast-2.amazonaws.com/dev` |
| **Cognito User Pool / Client ID** | `ap-southeast-2_C9gL8d7oB` / `4asn9au63bobbthj5tv02qm0so` |
| **SNS Platform Application (Android)** | `arn:aws:sns:ap-southeast-2:963348789774:app/GCM/shm-android-dev` |

---

## Testing and Verification Results

| Check | Status | Scope & Limitations |
|---|---|---|
| **Backend Unit Tests (`npm --prefix backend test`)** | **20 / 20 PASS** | Covers `phaseA.test.ts`–`phaseE.test.ts` (handler logic, RBAC, SSRF validator, state transitions, lease fencing, report export, template checks). Uses in-memory `PoolLike` mocks rather than a live PostgreSQL instance. |
| **Frontend Production Build (`npm --prefix frontend run build`)** | **PASS** | `tsc -b && vite build` (`115 modules transformed`). Note: the latest CSS button-hover fix is built locally in `frontend/dist` and pushed to Git; S3/CloudFront sync requires valid AWS CLI credentials. |
| **Android Build & Unit Tests (`android/`)** | **PASS** | `gradle` build and `ShmPayloadParserTest` pass; debug APK built with `google-services.json`. |
| **Live AWS End-to-End Verification** | **8 / 8 PASS** | Verified live in `ap-southeast-2` (SPA `/` & `/api/health`, Cognito auth, workspace/RBAC, monitor & SSRF protection, incident lifecycle, WebSocket delivery, report generation/download, and `shm-android-dev` SNS platform app). |
| **Real-Device Android Push Notification** | **Not Yet Verified** | Backend `pushSender` and SNS Platform Application `shm-android-dev` are configured, but end-to-end notification display on a physical Android phone has not yet been tested live. |
| **Amazon SES Outbound Email** | **Sandbox Limited** | SES operates in Sandbox mode; invitation and incident emails can only be delivered to verified SES identities until production access is requested. |

---

## Firebase Cloud Messaging Configuration

1. **Android Client:** Place your Firebase project's `google-services.json` (matching package `com.shm.responder`) in `android/app/google-services.json` (gitignored).
2. **Backend Secret:** Store the Firebase Admin SDK service account JSON in AWS Secrets Manager under `shm/dev/fcm-service-account` (never commit private key JSON files to Git; `*firebase-adminsdk*.json` and `*service-account*.json` are gitignored).
3. **SNS Platform Application:** Create/update the `GCM` platform application (`shm-android-dev`) using the Firebase service account credentials and pass its ARN as `SnsPlatformAppArn` to Stack 3.

---

## Cost Considerations and Teardown

Active resources in `ap-southeast-2` that incur ongoing charges while deployed:
- **Single-AZ NAT Gateway (`EnableNatGateway=true`):** ~$0.064/hr (~$46.72/mo 24/7) plus data transfer — primary cost driver. Can be paused via `EnableNatGateway=false` (disables outbound internet for health checks, SES, SNS, FCM, and WS `@connections`).
- **Aurora Serverless v2 (`0–2 ACU`):** $0 compute while auto-paused (`300s`), ~$0.15–$0.20/ACU-hr when active, plus storage/I/O and any retained manual snapshots.
- **AWS Secrets Manager:** ~$0.40/secret/month (`DBSecretArn` and `shm/dev/fcm-service-account`).

Follow the exact teardown order (empty S3 buckets → delete Stack 3 → delete Aurora instances/cluster → delete Stack 2 & retained secrets → wait for ENIs to clear → delete Stack 1) in [docs/DEPLOYMENT_AND_TEARDOWN_RUNBOOK.md](docs/DEPLOYMENT_AND_TEARDOWN_RUNBOOK.md).

---

## Documentation and References

- [Deployment & Teardown Runbook](docs/DEPLOYMENT_AND_TEARDOWN_RUNBOOK.md) — Staged CloudFormation/SAM deploy, Aurora Express VPC migration, SQL migrations, and safe teardown.
- [Final Technical Audit](docs/FINAL_TECHNICAL_AUDIT.md) — Pre-deployment architecture, security, database, IaC, and cost review.
- [CloudWatch Insights Queries](docs/CLOUDWATCH_INSIGHTS_QUERIES.md) — Log Insights queries for tracing `correlationId`, SSRF blocks, outbox delivery, WebSockets, and reports.
- [Historical Experiment Report (Phase 1–6)](docs/EXPERIMENT_REPORT.md) — Archived technical experiment report from the earlier Serverless File Processing baseline in this repository.
