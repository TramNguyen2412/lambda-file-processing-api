# Báo cáo Thực nghiệm & Kiến trúc Hệ thống: Service Health & Incident Management Platform (SHM)

> **Dự án:** Service Health & Incident Management Platform (SHM)  
> **Đối tượng xem xét:** Báo cáo kỹ thuật phục vụ review cùng Mentor  
> **Nền tảng & Runtime:** AWS Serverless (`ap-southeast-2`), Node.js 24 (`nodejs24.x`), TypeScript, React 18 + Vite, Kotlin Android, Amazon Aurora PostgreSQL Serverless v2  
> **Trạng thái tổng thể:** Đã hoàn thiện mã nguồn, triển khai trên AWS (`ap-southeast-2`, Account `963348789774`), kiểm thử đơn vị (`20/20` PASS), build Frontend & Android APK thành công, và kiểm thử live E2E trên AWS.

---

## 1. Tóm tắt điều hành (Executive Summary)

**Service Health & Incident Management Platform (SHM)** là nền tảng giám sát sức khỏe dịch vụ (uptime/latency) và quản lý sự cố (Incident Management) đa người dùng (multi-tenant) được xây dựng trên kiến trúc **AWS Serverless**.

### Vấn đề giải quyết & Khả năng chính
Các hệ thống API phân tán cần phát hiện sớm khi dịch vụ bên ngoài bị chậm hoặc ngừng hoạt động, tự động mở sự cố mà không tạo cảnh báo trùng lặp, điều phối xử lý theo vai trò nhóm, thông báo đa kênh kịp thời, và công bố trạng thái minh bạch cho người dùng cuối. SHM giải quyết bài toán này với các năng lực chính:
- **Quản lý Workspace & Phân quyền RBAC:** Cô lập dữ liệu giữa các tổ chức/nhóm với 4 vai trò (`owner`, `admin`, `responder`, `viewer`), xác thực qua **Amazon Cognito** và lời mời qua **Amazon SES**.
- **Giám sát định kỳ & Bảo vệ SSRF:** Kiểm tra các endpoint HTTP/HTTPS theo các chu kỳ được hỗ trợ (`60, 180, 300, 600, 900` giây) qua **EventBridge Scheduler → SQS → Lambda**, chặn toàn bộ dải IP nội bộ/loopback/metadata (`169.254.169.254`) và pin IP khi kết nối.
- **Phát hiện & Vòng đời Sự cố:** Tự động mở sự cố khi lỗi vượt ngưỡng (tôn trọng lịch bảo trì Maintenance Windows), hỗ trợ Acknowledge, Assign, Comment (`@mention`), Public Update, Escalation Policy, và Resolve.
- **Thông báo đa kênh theo Transactional Outbox:** Ghi sự kiện vào `outbox`, phát qua **SNS → SQS** tới **API Gateway WebSocket** (realtime web), **Amazon SES** (email), và **SNS Platform Application → Firebase Cloud Messaging (FCM)** (push notification trên Android).
- **Báo cáo độ tin cậy & Public Status Page:** Tính toán Uptime %, P95 latency, MTTA, MTTR; xuất báo cáo CSV/XLSX bất đồng bộ lên **Amazon S3**; cung cấp trang trạng thái công khai không cần đăng nhập qua **CloudFront**.

---

## 2. Yêu cầu nghiệp vụ & Tổng quan hệ thống

> **Phạm vi giám sát:** SHM **chỉ giám sát các API/dịch vụ bên ngoài đã tồn tại** (thông qua HTTP/HTTPS health check). SHM không tự tạo, host hay tự sửa chữa mã nguồn của các dịch vụ đích đó.

### Các khái niệm nghiệp vụ cốt lõi
| Khái niệm | Ý nghĩa & Vai trò trong SHM |
|---|---|
| **User & Workspace** | Người dùng đăng nhập qua Cognito. Mỗi **Workspace** là một không gian làm việc độc lập chứa dịch vụ, monitor, sự cố và thành viên riêng biệt. |
| **External Service** | Đại diện cho một hệ thống/API bên ngoài thuộc Workspace (ví dụ `Payment API`), có thể đánh dấu `is_public = true` để hiện trên Public Status Page. |
| **Monitor** | Cấu hình kiểm tra gắn với một Service: URL đích, HTTP method (`GET`/`HEAD`/`POST`), mã HTTP kỳ vọng (`200`), chu kỳ (`60, 180, 300, 600, 900` giây), timeout (`1,000`–`15,000` ms), ngưỡng lỗi (`failure_threshold`) và ngưỡng hồi phục (`recovery_threshold`). |
| **Health Check Result** | Kết quả của **mỗi lần đo đơn lẻ** (thành công/thất bại/timeout, mã HTTP, độ trễ `ms`, lý do lỗi) được lưu lịch sử trong Aurora. |
| **Incident** | Bản ghi **sự cố** cần con người xử lý: được mở tự động khi Monitor lỗi liên tiếp đạt `failure_threshold`, hoặc mở thủ công (`Declare Incident`). |
| **Notification** | Thông báo gửi tới từng thành viên qua 3 kênh (WebSocket, Email, Mobile Push) theo tùy chọn cá nhân. |
| **Report & Public Status Page** | Báo cáo độ tin cậy (reliability report) định kỳ/theo yêu cầu (CSV/XLSX) lưu trên S3; và trang công khai `/status/:slug` hiển thị sức khỏe các Service/Incident công khai. |

### Ứng dụng khách
- **Web Dashboard (React + TypeScript + Vite):** Quản trị toàn diện Workspace, RBAC, Services, Monitors, Incidents, Reports, Notifications, Settings và Public Status Page.
- **Android Companion App (`com.shm.responder`, Kotlin):** Ứng dụng native cho kỹ sư trực sự cố (on-call) để đăng nhập Cognito, chọn Workspace, xem Dashboard/Monitors/Incidents/Notifications, nhận Push Notification từ FCM/SNS và thao tác Acknowledge/Resolve/Comment trực tiếp trên điện thoại.

---

## 3. Kiến trúc hệ thống

### Sơ đồ kiến trúc tổng quan

```mermaid
flowchart TB
    WebUser["Web User (Browser)"]
    AndroidUser["Android App (com.shm.responder)"]
    TargetURL["External HTTP/HTTPS Services"]

    subgraph Edge["Edge & Authentication"]
        CF["Amazon CloudFront (SPA + /api/*)"]
        S3Web["Amazon S3 (FrontendBucket)"]
        Cognito["Amazon Cognito (User Pool + JWT)"]
    end

    subgraph API["API Gateway"]
        HttpApi["HTTP API v2 (JWT Authorizer + Public Route)"]
        WsApi["WebSocket API (wsAuthorizer)"]
    end

    subgraph Compute["AWS Lambda (25 Functions, Node.js 24, CommonLayer)"]
        ApiLambdas["REST API Handlers"]
        WsLambdas["WebSocket Handlers"]
        Dispatcher["healthCheckDispatcher (1m)"]
        Worker["healthCheckWorker"]
        Maint["maintenance (5m)"]
        OutboxPub["outboxPublisher (1m)"]
        NotifPersister["notificationPersister"]
        Senders["Channel Senders (wsBroadcaster, emailSender, pushSender, bounceHandler)"]
        ReportGen["reportGenerator"]
    end

    subgraph Async["Messaging, Scheduling & External Push"]
        EB["EventBridge Scheduler (1m / 5m)"]
        HCQ["SQS: HealthCheckQueue (+ DLQ)"]
        DomainSNS["SNS: DomainEventsTopic"]
        IngestQ["SQS: NotifIngestQueue (+ DLQ)"]
        DelivQ["SQS: Ws / Email / PushDeliveryQueues"]
        RepQ["SQS: ReportQueue (+ DLQ)"]
        SesBounce["SES Bounce Topic → SesBounceQueue"]
        SNSApp["SNS Platform App (shm-android-dev)"]
        SES["Amazon SES"]
        FCM["Firebase Cloud Messaging (HTTP v1)"]
    end

    subgraph Data["Data, Secrets & Observability"]
        Aurora[("Aurora PostgreSQL Serverless v2 (0-2 ACU, Private VPC)")]
        S3Reports["Amazon S3 (ReportsBucket)"]
        Secrets["AWS Secrets Manager"]
        CW["CloudWatch (Logs, EMF Metrics, Dashboard, Alarms)"]
    end

    WebUser --> CF
    CF --> S3Web
    CF -->|/api/*| HttpApi
    WebUser -->|Sign In / Sign Up| Cognito
    WebUser <-->|WSS| WsApi
    AndroidUser -->|Sign In| Cognito
    AndroidUser -->|REST API| HttpApi

    HttpApi --> ApiLambdas
    WsApi --> WsLambdas
    ApiLambdas --> Aurora
    ApiLambdas --> S3Reports
    ApiLambdas --> RepQ
    ApiLambdas --> SES

    EB --> Dispatcher
    EB --> OutboxPub
    EB --> Maint
    Dispatcher --> HCQ --> Worker
    Worker -->|HTTPS via NAT Gateway| TargetURL
    Worker --> Aurora

    OutboxPub --> DomainSNS --> IngestQ --> NotifPersister
    NotifPersister --> Aurora
    NotifPersister --> DelivQ --> Senders
    Senders -->|ManageConnections| WsApi
    Senders --> SES
    SES --> SesBounce --> Senders
    Senders --> SNSApp -->|FCM HTTP v1| FCM
    FCM --> AndroidUser

    EB --> ReportGen
    RepQ --> ReportGen
    ReportGen --> Aurora
    ReportGen --> S3Reports
    Compute --> Secrets
    Compute --> CW
```

### Kiến trúc triển khai theo 3 Stack + Aurora Express VPC
Theo [DEPLOYMENT_AND_TEARDOWN_RUNBOOK.md](DEPLOYMENT_AND_TEARDOWN_RUNBOOK.md), hạ tầng trên `ap-southeast-2` được tách thành 3 CloudFormation/SAM stacks để phân tách vòng đời mạng, dữ liệu và ứng dụng:
1. **Stack 1 (`shm-network-dev` — `template-network.yaml`):** VPC (`10.0.0.0/16`), 2 Private Subnets (AZ-a, AZ-b), 1 Public Subnet, Single-AZ NAT Gateway (có tham số `EnableNatGateway`), S3 Gateway Endpoint, và Security Groups (`LambdaSecurityGroup`, `AuroraSecurityGroup`).
2. **Stack 2 (`shm-database-dev` — `template-database.yaml`) + Aurora Express (`shm-aurora-dev`):** Tạo `DBSubnetGroup` và secret giữ lại `shm/dev/fcm-service-account`; cụm **Aurora PostgreSQL Serverless v2 (`0–2 ACU`, `SecondsUntilAutoPause: 300`)** được khởi tạo bằng AWS RDS CLI ở chế độ Express Configuration rồi chuyển vào Private VPC (`--enable-vpc-networking --no-enable-internet-access-gateway`).
3. **Stack 3 (`service-health-monitor-dev` — `template.yaml`):** Triển khai Cognito, HTTP API, WebSocket API, 25 Lambda functions + `CommonLayer`, SQS/DLQs, SNS, SES, EventBridge Schedules, S3 buckets, CloudFront, CloudWatch Dashboard (`SHM-Operations-dev`) và AWS Budget.

---

## 4. Các luồng xử lý End-to-End chi tiết

### 4.1. Xác thực và Quản lý Workspace
1. Người dùng đăng ký/đăng nhập trên Web (`amazon-cognito-identity-js`) hoặc Android (`CognitoAuthClient` gọi `USER_PASSWORD_AUTH`) để nhận **Cognito `IdToken`** (chứa `sub`, `email`, `name`).
2. Mọi request tới HTTP API đi qua **Cognito JWT Authorizer** tại API Gateway, sau đó Lambda gọi `extractAuthUser` và `ensureUser` (upsert bảng `users` trong Aurora).
3. Khi tạo Workspace (`POST /api/workspaces`), `workspaceApi` tạo đồng thời bản ghi `workspaces` và `workspace_members` với role `owner` trong cùng một ACID transaction.
4. Mọi API cấp Workspace đều kiểm tra vai trò từ PostgreSQL (`owner > admin > responder > viewer`) và cô lập dữ liệu bằng khóa ngoại tổ hợp `(workspace_id, service_id)` / `(workspace_id, monitor_id)`.
5. Khi mời thành viên (`POST .../invite`), `invitationHandler` lưu `sha256(token)` vào bảng `invitations` và gửi link qua **Amazon SES**; nếu gửi email thất bại (ví dụ địa chỉ chưa verify trong SES Sandbox), bản ghi lời mời được hủy/rollback sạch sẽ.

### 4.2. Quản lý Service và Monitor
1. `admin` hoặc `owner` tạo Service (`POST .../services`), sau đó tạo Monitor (`POST .../monitors`) với các tham số:
   - **Interval (`60, 180, 300, 600, 900` giây):** Các mốc chu kỳ hợp lệ được validator và DB hỗ trợ để hệ thống lên lịch kiểm tra (ví dụ `60` giây = mỗi phút).
   - **Timeout (`1,000`–`15,000` ms):** Thời gian tối đa chờ phản hồi từ endpoint đích trước khi tính là `timeout`.
   - **HTTP Method (`GET`, `HEAD`, `POST`):** Phương thức gửi tới URL đích.
   - **Failure / Recovery Threshold (`1`–`10`):** Số lần lỗi liên tiếp để mở Incident, và số lần thành công liên tiếp để tự động đóng Incident.
2. Trước khi lưu vào Aurora, `validateMonitorUrl` kiểm tra **SSRF**: chỉ cho phép `http/https` và cổng `80, 443, 8080, 8443`; phân giải DNS và chặn toàn bộ IP private/loopback/link-local/IMDS (`169.254.169.254`)/CGNAT/ULA/IPv4-mapped IPv6 (`::ffff:127.0.0.1`).

### 4.3. Pipeline Kiểm tra Sức khỏe Định kỳ (Scheduled Health Check)

```mermaid
sequenceDiagram
    participant EB as EventBridge Scheduler (rate 1m)
    participant Disp as healthCheckDispatcher
    participant DB as Aurora PostgreSQL
    participant SQS as HealthCheckQueue (+ DLQ)
    participant Work as healthCheckWorker
    participant Ext as External API (via NAT GW)

    EB->>Disp: Trigger mỗi 1 phút
    Disp->>DB: SELECT monitors WHERE next_check_at <= NOW() FOR UPDATE SKIP LOCKED
    Disp->>DB: Set in_flight=TRUE, dispatch_lease_token, next_check_at
    Disp->>SQS: sendMessageBatch (tối đa 10 monitors/batch)
    SQS->>Work: Invoke worker
    Work->>DB: Kiểm tra dispatch_lease_token & maintenance_windows
    Work->>Ext: validateMonitorUrl + probeHttpEndpoint (pin IP, <=15s, <=64KB)
    Ext-->>Work: HTTP Status + Latency (ms)
    Work->>DB: Ghi health_check_results, cập nhật trạng thái monitor & mở/đóng Incident + outbox
```

- **Tách biệt trách nhiệm:** **EventBridge Scheduler** chỉ kích hoạt đúng nhịp 1 phút; **Dispatcher** chịu trách nhiệm chia việc không trùng lặp nhờ `FOR UPDATE SKIP LOCKED` và `dispatch_lease_token`; **SQS** làm bộ đệm điều tiết tải và thử lại (nếu Worker crash quá `maxReceiveCount`, message chuyển sang **HealthCheckDLQ**); **Worker** thực hiện probe SSRF-safe ra Internet qua NAT Gateway và ghi kết quả.
- **Idempotency & Lease Fencing:** Worker đối chiếu `dispatch_lease_token` trước khi ghi nhận kết quả; nếu delivery bị trễ hoặc trùng lặp, Worker bỏ qua an toàn.

### 4.4. Phát hiện Sự cố & Vòng đời Incident
1. **Tự động mở & Chống trùng:** Khi `consecutive_failures >= failure_threshold` (và không nằm trong Maintenance Window đang bật `suppress_alerts = TRUE`), `healthCheckWorker` chèn bản ghi vào `incidents` với `ON CONFLICT DO NOTHING` trên partial unique index `idx_incidents_open_monitor` — đảm bảo mỗi monitor tại một thời điểm chỉ có tối đa 1 sự cố đang mở.
2. **Tự động hồi phục:** Khi monitor khỏe lại đủ `recovery_threshold` lần liên tiếp, Worker tự chuyển Incident sang `resolved` và phát sự kiện `INCIDENT_RESOLVED`.
3. **Xử lý thủ công & Leo thang:** Người dùng (`responder` trở lên) có thể `Acknowledge`, `Assign`, đổi trạng thái (`investigating` → `identified` → `monitoring` → `resolved`, trạng thái `resolved` là kết thúc và trả `409` nếu cố sửa lại), `Comment` (hỗ trợ `@email` để phát event `INCIDENT_MENTIONED`), và `Post Public Update`. Scheduler 5 phút (`maintenance.ts`) kiểm tra các `escalation_policies` để leo thang sự cố chưa được Ack.

### 4.5. Phân phối Thông báo Đa kênh (Notification Delivery)

```mermaid
flowchart LR
    Outbox[("Aurora: outbox")] -->|rate 1m| Pub["outboxPublisher"]
    Pub --> SNS["SNS DomainEventsTopic"]
    SNS --> IngestQ["NotifIngestQueue"]
    IngestQ --> Persister["notificationPersister"]
    Persister -->|1 TX| DBNotif[("notifications + notification_deliveries")]
    Persister --> WsQ["WsDeliveryQueue"]
    Persister --> EmailQ["EmailDeliveryQueue"]
    Persister --> PushQ["PushDeliveryQueue"]
    WsQ --> WsB["wsBroadcaster"] --> WsApi["WebSocket @connections"]
    EmailQ --> EmailS["emailSender"] --> SES["Amazon SES"]
    PushQ --> PushS["pushSender"] --> SnsApp["SNS Platform App"] --> FCM["FCM HTTP v1"]
```

- **Tách biệt bản ghi DB và Kênh gửi:** `notificationPersister` tạo bản ghi `notifications` (để Web/Android đọc lại bất cứ lúc nào qua `GET /api/notifications`) và tối đa 3 bản ghi `notification_deliveries` (`ws`, `email`, `push`) tùy theo `notification_preferences` của từng user.
- **Lưu ý độ trễ Outbox và độ trễ giao nhận thực tế:** `outboxPublisher` chạy theo lịch `rate(1 minute)` của EventBridge Scheduler (và quét phục hồi các `notification_deliveries` còn `pending` quá 1 phút). Tuy nhiên, lịch `1 phút` chỉ là chu kỳ quét của publisher, không đảm bảo mọi thông báo luôn tới đích trong đúng 60 giây: độ trễ end-to-end thực tế còn phụ thuộc vào thời gian xử lý hàng đợi SQS, cold start Lambda, và cơ chế retry khi kênh đích tạm lỗi.
- **Xử lý lỗi từng kênh:** `wsBroadcaster` tự xóa kết nối chết khi API Gateway trả `410 Gone`; `emailSender` bỏ qua các user có `email_bounced = TRUE` (do `bounceHandler` cập nhật từ `SesBounceQueue`); `pushSender` gửi payload chuẩn `fcmV1Message` qua SNS và vô hiệu hóa token (`is_active = FALSE`) khi thiết bị báo `UNREGISTERED`.

### 4.6. Phản hồi Sự cố trên Trình duyệt & Android
- Trên **Web**, `App.tsx` xin `ws_ticket` dùng 1 lần (30s TTL) qua `POST /api/ws/ticket` để kết nối `WebSocketApi`; khi nhận frame mới, badge chuông và danh sách thông báo cập nhật không cần F5.
- Trên **Android (`SHM Responder`)**, token được lưu mã hóa bằng **AndroidKeyStore (AES-256-GCM)** và tự động làm mới qua Cognito `REFRESH_TOKEN_AUTH`. Sau khi đăng nhập và chọn Workspace, app tự đăng ký FCM token qua `POST /api/devices/register`. Khi thiết bị nhận được Push Notification từ FCM/SNS và người dùng chạm vào thông báo, app sẽ deep-link vào `IncidentDetailActivity` để Ack, Comment hoặc Resolve.

### 4.7. Báo cáo & Public Status Page
- Yêu cầu báo cáo (`POST .../reports`) hoặc lịch chạy định kỳ (`maintenance.ts`) đưa job vào `ReportQueue` (`VisibilityTimeout: 720s`). `reportGenerator` giữ DB lease 5 phút, tính toán metrics (`uptimePct`, `avgResponseMs`, `p95ResponseMs`, `downtimeMinutes` gộp các khoảng trùng nhau, `MTTA`, `MTTR`), xuất CSV/XLSX vào `/tmp`, upload lên `ReportsBucket` (vòng đời 30 ngày) và phát `REPORT_GENERATED`. Người dùng tải về qua Presigned URL 5 phút.
- **Public Status Page** (`GET /api/public/status/{slug}`) được CloudFront chuyển tiếp tới HTTP API với giới hạn `10 req/s` và `Cache-Control: public, max-age=15`, chỉ trả về các service, incident và maintenance window có `is_public = TRUE`.

### 4.8. Quan sát Hệ thống (Observability)
- Các Lambda handler xuất log JSON có cấu trúc qua `logger.ts`, chứa các trường ngữ cảnh phù hợp với từng handler và sự kiện (như `correlationId`, `workspaceId`, `userId`, `monitorId`, `incidentId` khi có trong ngữ cảnh xử lý), đồng thời tự động che (`[REDACTED]`) các trường nhạy cảm như `Authorization`, `ticket`, `token`, `password`.
- `healthCheckWorker` và `reportGenerator` xuất **CloudWatch Embedded Metric Format (EMF)** dưới namespace `SHM/Platform` (`HealthCheckLatencyMs`, `HealthCheckFailures`, `ReportsGenerated`).
- CloudWatch Dashboard `SHM-Operations-dev` theo dõi 4 nhóm: Lambda Errors/Throttles, SQS Queue Age & DLQ Depth, Aurora Connections & ACU, và SHM Custom EMF Metrics; cùng các mẫu truy vấn tại [CLOUDWATCH_INSIGHTS_QUERIES.md](CLOUDWATCH_INSIGHTS_QUERIES.md).

---

## 5. Trách nhiệm các AWS Services trong SHM

| AWS Service | Vai trò trong SHM | Luồng sử dụng | Lý do lựa chọn |
|---|---|---|---|
| **Amazon CloudFront + S3** | Phục vụ React SPA, định tuyến `/api/*` và lưu file báo cáo (`ReportsBucket`) | Web UI, Status Page, Reports | Giảm độ trễ, đồng nhất origin cho `/api/*`, OAC bảo mật S3 private |
| **Amazon Cognito** | Quản lý danh tính, đăng ký/xác nhận email và cấp JWT (`IdToken`) | Auth Web & Android | Xác thực chuẩn hóa tại API Gateway Authorizer |
| **API Gateway HTTP API v2** | Cổng REST API chính (JWT Authorizer) và route public status page | Toàn bộ thao tác API | Chi phí thấp, tích hợp native Cognito JWT & Lambda |
| **API Gateway WebSocket API** | Duy trì kết nối `WSS` và đẩy thông báo realtime qua `@connections` | Thông báo Web | Tách biệt giao tiếp hai chiều với REST API |
| **AWS Lambda (25 functions)** | Thực thi API, Dispatcher, Worker, Outbox Publisher, Channel Senders, Report Generator | Toàn hệ thống | Co giãn tự động, pay-per-use, chia sẻ code qua `CommonLayer` |
| **Aurora PostgreSQL Serverless v2** | Lưu trữ quan hệ, ACID transaction, `SKIP LOCKED`, `outbox`, lịch sử check | Toàn hệ thống | Tương thích PostgreSQL, auto-pause `0 ACU` tiết kiệm chi phí |
| **Amazon EventBridge Scheduler** | Kích hoạt định kỳ mỗi 1 phút (`dispatcher`, `outboxPublisher`), 5 phút (`maintenance`, `reportScheduleSweep`) | Health Check, Outbox, Escalation, Reports | Thay thế cron server cố định bằng lịch Serverless |
| **Amazon SQS + DLQ** | Hàng đợi tách tải cho Health Check, Notification Ingest/Delivery, Reports, Audit/Summary | Async Workers | Chống mất job, kiểm soát retry và cô lập lỗi vào DLQ |
| **Amazon SNS** | Phát tán `DomainEventsTopic`, nhận bounce từ SES, và làm gateway tới FCM (`shm-android-dev`) | Fan-out & Mobile Push | Fan-out 1-nhiều và tích hợp FCM HTTP v1 không cần giữ SDK Firebase trên mọi worker |
| **Amazon SES** | Gửi email mời thành viên và email cảnh báo sự cố | Invitations & Email alerts | Dịch vụ gửi mail AWS tích hợp Configuration Set theo dõi bounce |
| **AWS Secrets Manager** | Lưu thông tin đăng nhập Aurora và Firebase Service Account (`shm/dev/fcm-service-account`) | DB & FCM | Không hardcode mật khẩu/private key trong mã nguồn hay biến môi trường |
| **Amazon CloudWatch** | Lưu JSON Logs, EMF Metrics, Dashboard `SHM-Operations-dev`, Alarms | Observability | Truy vết sự cố theo `correlationId` và giám sát sức khỏe hạ tầng |
| **VPC (Private Subnets, Security Groups & NAT Gateway)** | Private Subnets và Security Groups kiểm soát cô lập mạng cho Aurora/Lambda; NAT Gateway cấp đường ra Internet cho Lambda trong subnet riêng | Network & Security | Bảo vệ database khỏi truy cập công khai, đồng thời cho phép Worker/Sender gọi ra endpoint ngoài, SES, SNS/FCM |

### Phân biệt nhanh các cặp dịch vụ dễ nhầm
- **HTTP API vs WebSocket API:** HTTP API xử lý request-response ngắn (CRUD); WebSocket API giữ kết nối `WSS` để server chủ động đẩy thông báo về trình duyệt.
- **EventBridge Scheduler vs SQS:** Scheduler tạo **nhịp thời gian** (`rate(1m)`); SQS là **hàng đợi công việc** đệm dữ liệu giữa producer và worker.
- **SQS vs DLQ:** SQS chứa message đang chờ xử lý/retry; DLQ chỉ nhận message thất bại vượt quá số lần retry để tránh nghẽn luồng chính.
- **SNS vs SES:** SNS là bus phát tán sự kiện nội bộ & cổng push mobile; SES là dịch vụ gửi email SMTP/API.
- **WebSocket vs FCM:** WebSocket đẩy thông báo khi trình duyệt đang mở tab Web; FCM đẩy thông báo tới hệ điều hành Android ngay cả khi đóng app.
- **S3 vs Aurora:** Aurora lưu dữ liệu có cấu trúc và trạng thái giao dịch; S3 lưu file tĩnh (SPA) và file nhị phân dung lượng lớn (CSV/XLSX reports).

---

## 6. Tổng quan triển khai mã nguồn

- **Hạ tầng IaC (`template-network.yaml`, `template-database.yaml`, `template.yaml`):** Mỗi trong số 25 Lambda có một `AWS::IAM::Role` riêng theo nguyên tắc quyền tối thiểu (least-privilege), không dùng `Resource: "*"`.
- **Database Migrations (`sql/shm/001`–`004`):** 4 file SQL idempotent tạo đầy đủ bảng nền tảng, monitoring, incidents/notifications/outbox, và reports/schedules.
- **Backend (`backend/src/`):** 25 Lambda handlers trong `handlers/` kết hợp tầng dùng chung `layer/` (`auth.ts`, `pgHelper.ts`, `ssrfValidator.ts`, `logger.ts`, `responseBuilder.ts`, `reliabilityExporter.ts`) đóng gói vào `CommonLayer`.
- **Frontend (`frontend/src/`):** React 18 + Vite với React Router v6, theme SaaS nền sáng, kết nối WebSocket toàn cục, tự động làm mới phiên Cognito khi gặp `401`, và cơ chế tự thử lại khi Aurora cold-resume (`503`/`504`).
- **Android (`android/`):** Ứng dụng Kotlin native (`minSdk 26`, `targetSdk 35`) dùng `AndroidKeyStore` AES-GCM bảo vệ token, tự động refresh `IdToken`, đồng bộ FCM token với `POST /api/devices/register`, và deep-link mở chi tiết sự cố.

---

## 7. Kết quả triển khai và Kiểm thử

| Hạng mục | Phạm vi & Bằng chứng | Trạng thái |
|---|---|---|
| **Local Backend Unit Tests (`npm --prefix backend test`)** | **20 / 20 tests PASS** (`phaseA.test.ts`–`phaseE.test.ts`): kiểm tra RBAC, SSRF validator (kể cả Node 24 `lookup({ all: true })`), lease fencing, state transitions, report CSV/XLSX, log redaction, và static checks cho SAM/SQL. *Lưu ý: dùng mock `PoolLike` thay cho PostgreSQL thật.* | **PASS** |
| **Frontend Production Build (`npm --prefix frontend run build`)** | `tsc -b && vite build` (`115 modules transformed`) biên dịch thành công. | **PASS** |
| **Android Build & Unit Tests (`gradlew.bat`)** | `:app:testDebugUnitTest` (`ShmPayloadParserTest`) và `:app:assembleDebug` tạo `app-debug.apk` thành công. | **PASS** |
| **AWS Stack Deployment (`ap-southeast-2`)** | Stack `shm-network-dev`, `shm-database-dev` + `shm-aurora-dev` (Express VPC), và `service-health-monitor-dev` đã triển khai hoàn chỉnh; cấu hình `shm-android-dev` SNS Platform Application. | **Deployed** |
| **Live AWS End-to-End Verification** | Đã kiểm chứng trực tiếp trên AWS (`d2fot19x1jnhff.cloudfront.net`): Cognito signup/login, Workspace & RBAC, mời thành viên qua SES (địa chỉ đã verify), Monitor `https://httpbin.org/status/200` (`Up`) & `500` (`Failure` + auto-incident), Acknowledge/Assign/Comment/`@mention`/Resolve, WebSocket realtime, Public Status Page, Report CSV/XLSX tải từ S3, và CloudWatch Dashboard/Logs (`SHM-Operations-dev`). | **Verified Live** |
| **Real-Device Android Push Display** | Đã sửa payload `fcmV1Message` trong `pushSender.ts` và bổ sung quyền `sns:SetEndpointAttributes` / `sns:Publish` trên `app/GCM/*` trong `template.yaml`; **chưa xác nhận nhận hiển thị notification thực tế trên điện thoại vật lý sau lần deploy quyền IAM mới nhất**. | **Pending Final Device Check** |
| **Amazon SES Outbound Email** | Chỉ gửi được tới các email đã verify trong AWS SES Console do tài khoản đang ở chế độ **SES Sandbox**. | **Sandbox Limited** |

---

## 8. Quyết định kỹ thuật, Đánh đổi (Trade-offs) & Giới hạn

- **Tách 3 Stack & Aurora Express VPC:** Giúp tái tạo hoặc tạm dừng tầng ứng dụng mà không xóa dữ liệu/secret, đồng thời tuân thủ giới hạn Free Plan khi tạo cụm Aurora Express rồi chuyển vào Private VPC.
- **Aurora Serverless v2 (`0–2 ACU`, auto-pause `300s`):** Tiết kiệm chi phí compute khi nhàn rỗi (`$0`), nhưng đánh đổi độ trễ khởi động lại (~15–30s) sau khi ngủ đông; được xử lý bằng retry ở `apiFetch` (Web) và `ShmApiClient` (Android).
- **Scheduler + Dispatcher + SQS + Worker:** Tránh timeout của Lambda đồng bộ khi số lượng monitor tăng, cô lập lỗi vào DLQ, nhưng độ phân giải lịch tối thiểu là 1 phút.
- **Transactional Outbox (`rate 1m`):** Đảm bảo không mất thông báo khi SNS/SQS gặp sự cố tạm thời, đánh đổi bằng độ trễ quét tối đa 1 phút ở tầng Outbox Publisher (cộng thêm thời gian xử lý SQS/retry ở các kênh đích) thay vì phát tức thời ngay trong request API.
- **Bảo vệ SSRF ở cả lúc tạo lẫn lúc chạy (`probeHttpEndpoint`):** Ngăn DNS rebinding bằng cách pin IP đã kiểm tra vào `lookup` của Node.js HTTP/HTTPS request.
- **Chi phí vận hành cần lưu ý:** **Single-AZ NAT Gateway** (~`$46.72`/tháng nếu bật 24/7) là thành phần tốn chi phí cố định lớn nhất (cần chuyển `EnableNatGateway=false` hoặc teardown theo Runbook khi không thử nghiệm); bên cạnh Aurora active ACU và 2 Secrets Manager secrets (~`$0.40`/secret/tháng).

---

## 9. Kết luận và Bài học kỹ thuật

Dự án **SHM** thể hiện đầy đủ quy trình thiết kế, triển khai và vận hành một hệ thống Cloud Serverless hoàn chỉnh từ đầu đến cuối:

- **Năng lực kỹ thuật đã kiểm chứng:** Thiết kế hạ tầng đa stack tách biệt vòng đời mạng/dữ liệu/ứng dụng (VPC, Private Subnets, Security Groups, NAT Gateway), mô hình dữ liệu đa người dùng với khóa ngoại tổ hợp và RBAC phía server, phòng chống SSRF ở cả tầng kiểm tra URL lẫn tầng kết nối mạng (IP pinning), xử lý bất đồng bộ tin cậy (SQS/DLQ, `FOR UPDATE SKIP LOCKED`, lease fencing, Transactional Outbox), tích hợp realtime WebSocket và Mobile Push (SNS → FCM), xuất báo cáo streaming S3, và quan sát hệ thống qua CloudWatch Logs/EMF Metrics/Dashboard.
- **Giới hạn kiểm thử còn lại:** Các kiểm thử đơn vị cục bộ (`20/20` PASS) sử dụng mock PostgreSQL thay cho database thật; email qua Amazon SES hiện bị giới hạn trong chế độ Sandbox (chỉ gửi tới các địa chỉ đã verify); một số thao tác quản trị xóa/hủy vừa bổ sung ở tầng UI/API (hủy lời mời, xóa báo cáo S3, đánh dấu đã đọc tất cả thông báo) đã qua kiểm tra build/test cục bộ và chờ lần deploy tiếp theo lên AWS để kiểm chứng trực tiếp. Tổng thể, kiến trúc và mã nguồn đã đáp ứng đầy đủ mục tiêu bài toán giám sát sức khỏe dịch vụ và quản lý sự cố.

---

## 10. Ghi chú lịch sử — Thử nghiệm Xử lý File Serverless (Legacy)

Trước khi phát triển SHM, repository này từng lưu trữ dự án thực nghiệm **`lambda-file-processing-api`** (Phase 1–6) giải quyết bài toán xử lý file Excel (`.xlsx`) trên AWS Serverless — bao gồm khảo sát giới hạn payload ~4.50 MiB qua API Gateway và streaming tới ~190 MiB qua Lambda Function URL, xử lý bất đồng bộ S3 → PostgreSQL (`file_jobs`), SQS/DLQ reprocessing, SNS Fan-out, EventBridge maintenance, và đo đạc cache đa tầng (L1 Container Cache `0–1 ms` → L2 ElastiCache Redis `1–2 ms` → RDS PostgreSQL `779 ms`).

Dự án thử nghiệm đó độc lập với kiến trúc SHM hiện tại và toàn bộ nội dung gốc được lưu trữ nguyên vẹn tại [docs/LEGACY_FILE_PROCESSING_EXPERIMENTS.md](LEGACY_FILE_PROCESSING_EXPERIMENTS.md).
