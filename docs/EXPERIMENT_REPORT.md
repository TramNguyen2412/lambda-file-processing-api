# Báo cáo Kiến trúc & Luồng Nghiệp vụ Hệ thống: Service Health & Incident Management Platform (SHM)

> **Dự án:** Service Health & Incident Management Platform (SHM)  
> **Nền tảng:** AWS Serverless (`ap-southeast-2`), Node.js 24, TypeScript, React 18 + Vite, Kotlin Android, Aurora PostgreSQL Serverless v2  
> **Mục tiêu tài liệu:** Giải thích cách toàn bộ hệ thống SHM vận hành thông qua **các luồng nghiệp vụ thực tế từ đầu đến cuối**, lý do từng AWS service xuất hiện, và trạng thái kiểm thử thực tế trên AWS.

---

## Phần 1 — Tổng quan Hệ thống (System Overview)

### 1.1. SHM giải quyết bài toán gì?
Khi một công ty vận hành nhiều dịch vụ hoặc API (ví dụ API thanh toán `Payment API`, cổng đăng nhập, webhook đối tác), làm sao biết ngay lập tức khi một API bị chậm, trả lỗi `HTTP 500`, hoặc sập hoàn toàn — trước khi khách hàng gọi điện phàn nàn? Và khi sự cố xảy ra, làm sao gom các lần lỗi liên tiếp thành **một sự cố duy nhất** để cả đội kỹ thuật phối hợp xử lý, nhận thông báo trên Web/Email/Điện thoại, và công khai trạng thái cho người dùng?

**SHM** giải quyết trọn vẹn bài toán đó theo mô hình SaaS đa người dùng (multi-tenant).

### 1.2. Phạm vi hệ thống (Ranh giới rất quan trọng)
- **SHM chỉ giám sát các API/dịch vụ bên ngoài đã tồn tại** (bằng cách gửi HTTP/HTTPS request định kỳ tới URL của chúng).
- **SHM không tạo ra, không host, và không tự sửa chữa mã nguồn của các API bên ngoài đó.** Ví dụ: khi `Payment API` trả `HTTP 500`, SHM ghi nhận lỗi, mở Incident và báo cho kỹ sư trực để họ tự vào sửa `Payment API`.

### 1.3. Đối tượng sử dụng & Các nghiệp vụ chính
- **Admin / Owner:** Tạo Workspace, mời thành viên, phân quyền RBAC, cấu hình `Service` và `Monitor`, đặt lịch bảo trì (`Maintenance Window`), thiết lập quy tắc leo thang (`Escalation Policy`), bật Public Status Page và quản lý báo cáo.
- **Responder (Kỹ sư trực sự cố):** Theo dõi sức khỏe dịch vụ trên Web & App Android, nhận cảnh báo qua WebSocket / Email / Push Notification, bấm **Acknowledge** (nhận xử lý), thảo luận nội bộ (`@mention`), cập nhật tiến độ công khai, và **Resolve** (đóng sự cố).
- **Viewer / Người dùng cuối:** Viewer xem dữ liệu nội bộ ở chế độ chỉ đọc; người dùng cuối xem Public Status Page (`/status/:slug`) mà không cần đăng nhập.

---

## Phần 2 — Các Khái niệm Nghiệp vụ Cốt lõi & Mối liên kết

Để hiểu cách hệ thống chạy, hãy hình dung qua một ví dụ xuyên suốt: công ty vận hành dịch vụ **`Payment API`** trong workspace **`Demo Production`**.

```text
Workspace ("Demo Production")
 ├── Members (User A: owner, User B: responder, User C: viewer)
 ├── Service ("Payment API", is_public = true)
 │    ├── Monitor ("Checkout Health", GET https://api.payment.com/health, mỗi 60s)
 │    │    └── Health Check Results (10:00 OK 120ms → 10:01 500 → 10:02 500 → 10:03 500)
 │    └── Incident ("Checkout Health is down", Sev2, status = investigating)
 │         ├── Timeline & Comments (CREATED → ACKNOWLEDGED → Comment @userB → RESOLVED)
 │         └── Notifications (gửi tới User A, User B qua WebSocket / Email / Android Push)
 └── Reports (báo cáo độ tin cậy CSV/XLSX tổng hợp Uptime %, Latency, MTTA, MTTR lên S3)
```

- **Workspace & User / Member / Role:** Một `User` (định danh bằng Cognito `sub`) có thể tham gia nhiều `Workspace`. Bảng `workspace_members` gắn `(workspace_id, user_id)` với một `role` (`owner > admin > responder > viewer`). Nhờ vậy, `User` ở Workspace này không bao giờ xem được dữ liệu của Workspace khác.
- **Service vs Monitor:** `Service` là đối tượng nghiệp vụ tổng quát (ví dụ `Payment API`). Một Service có thể có một hoặc nhiều `Monitor` — mỗi Monitor đại diện cho một endpoint cụ thể cần đo đạc định kỳ.
- **Health Check Result vs Incident:** Một lần đo thất bại đơn lẻ tạo ra một bản ghi `health_check_results` (`failure` hoặc `timeout`). Chỉ khi số lần lỗi liên tiếp đạt `failure_threshold` (ví dụ 3 lần liên tiếp), hệ thống mới mở một `Incident` duy nhất cho Monitor đó.
- **Notification & Report:** Mọi thay đổi quan trọng của Incident phát sinh `Notification` gửi tới đúng thành viên trong Workspace; còn `Report` tổng hợp dữ liệu lịch sử thành file CSV/XLSX tải về từ S3.

---

## Phần 3 — Các AWS Services & Trách nhiệm trong SHM

Thay vì liệt kê rời rạc, bảng dưới đây gắn từng AWS service vào **vấn đề thực tế nó giải quyết** trong SHM:

| AWS Service | Giải quyết vấn đề gì trong SHM? | Thành phần tương tác trực tiếp |
|---|---|---|
| **Amazon CloudFront + S3 (`FrontendBucket`)** | Phục vụ giao diện React SPA nhanh trên toàn cầu và gộp chung domain `/api/*` về API Gateway để tránh lỗi CORS phức tạp; giữ S3 bucket ở chế độ private (OAC). | Trình duyệt Web → CloudFront → S3 / HTTP API |
| **Amazon Cognito** | Quản lý đăng ký, xác nhận email, đăng nhập và cấp JWT (`IdToken` chứa `sub`, `email`, `name`). | Web & Android → Cognito → HTTP API Authorizer |
| **API Gateway HTTP API v2** | Cổng tiếp nhận các request REST ngắn (tạo Workspace, Monitor, Ack Incident, tải Report), tự động kiểm tra JWT trước khi gọi Lambda. | CloudFront / Android → HTTP API → API Lambdas |
| **API Gateway WebSocket API** | Giữ kết nối hai chiều (`WSS`) với trình duyệt đang mở để server chủ động đẩy thông báo mới mà không cần client hỏi liên tục (polling). | Web Browser ↔ WebSocket API (`wsAuthorizer`, `wsConnect`, `wsDisconnect`, `wsBroadcaster`) |
| **AWS Lambda (25 functions + `CommonLayer`)** | Chạy logic API và worker xử lý nền theo sự kiện, tự co giãn và chỉ tính tiền khi chạy; dùng chung thư viện `pg`, logger, SSRF validator qua `CommonLayer`. | API Gateway, SQS, EventBridge → Lambda |
| **Aurora PostgreSQL Serverless v2 (`0–2 ACU`)** | Lưu dữ liệu quan hệ với ACID transaction (Workspace, RBAC, Monitors, Health Check Results, Incidents, Outbox, Notifications); tự ngủ (`0 ACU`) khi nhàn rỗi. | VPC Lambdas → Secrets Manager → Aurora |
| **Amazon EventBridge Scheduler** | Tạo **nhịp thời gian định kỳ** để đánh thức hệ thống: `rate(1 minute)` cho Dispatcher & Outbox Publisher, `rate(5 minutes)` cho Maintenance/Escalation & Report Schedule Sweep. | EventBridge → `healthCheckDispatcher`, `outboxPublisher`, `maintenance`, `reportGenerator` |
| **Amazon SQS (+ Dead-Letter Queues)** | Xếp hàng công việc bất đồng bộ để tách tải, tự động retry khi worker lỗi tạm thời, và đẩy job chết sang DLQ để không làm tắc hệ thống chính. | Dispatcher/Persister/ReportAPI → SQS → Worker Lambdas |
| **Amazon SNS** | Phát tán sự kiện theo mô hình Publish/Subscribe (`DomainEventsTopic`), nhận sự kiện email lỗi (`SesBounceTopic`), và làm cổng trung chuyển tới FCM (`Platform App shm-android-dev`). | `outboxPublisher` → SNS → `NotifIngestQueue` / `AuditQueue` / `SummaryQueue`; `pushSender` → SNS → FCM |
| **Amazon SES** | Gửi email mời thành viên và email cảnh báo sự cố; báo bounce/complaint về SNS để chặn gửi lặp cho địa chỉ hỏng. | `invitationHandler`, `emailSender` → SES → `SesBounceTopic` |
| **Firebase Cloud Messaging (FCM HTTP v1)** | Đưa thông báo đẩy (push notification) tới đúng thiết bị Android vật lý ngay cả khi app đã đóng. | AWS SNS (`shm-android-dev`) → FCM → Android App |
| **Amazon S3 (`ReportsBucket`)** | Lưu file báo cáo CSV/XLSX dung lượng lớn (tự xóa sau 30 ngày) và cấp Presigned GET URL 5 phút để tải an toàn. | `reportGenerator` → S3 ← `reportApi` (Presigned URL) |
| **AWS Secrets Manager** | Lưu mật khẩu Aurora và Firebase Service Account JSON (`shm/dev/fcm-service-account`) tách khỏi mã nguồn. | Lambdas → Secrets Manager |
| **Amazon CloudWatch** | Thu thập JSON Logs, Custom EMF Metrics (`SHM/Platform`), Dashboard `SHM-Operations-dev`, Alarms và Logs Insights. | Toàn bộ Lambdas & API Gateway → CloudWatch |
| **VPC (Private Subnets, Security Groups, NAT Gateway)** | Private Subnets + Security Groups cô lập Aurora khỏi Internet; NAT Gateway cấp đường ra Internet cho các Lambda nằm trong private subnet. | Lambdas ↔ Aurora (nội bộ); Worker/Senders → NAT GW → Internet |

### Phân biệt các thành phần rất dễ nhầm
- **EventBridge Scheduler vs SQS:** Scheduler là **đồng hồ báo thức** (`mỗi 1 phút gọi Dispatcher`); SQS là **băng chuyền chứa việc** (`chứa danh sách 50 monitor cần đo`).
- **SQS Queue vs Dead-Letter Queue (DLQ):** SQS chứa việc đang chờ chạy hoặc retry; DLQ chỉ giữ những message đã thử lại thất bại nhiều lần để kỹ sư kiểm tra riêng.
- **Dispatcher Lambda vs Worker Lambda:** Dispatcher **không tự gọi HTTP ra ngoài** — nó chỉ hỏi Aurora xem monitor nào đến hạn rồi chia vào SQS; Worker mới là người gọi HTTP ra API đích.
- **SNS vs SES:** SNS là **bộ phát tán sự kiện** (Publish/Subscribe) và **cổng kết nối FCM**; SES là **dịch vụ gửi Email**.
- **SNS Mobile Push Endpoint vs FCM:** SNS quản lý danh sách `EndpointArn` gắn với từng thiết bị của user và gọi sang Google **FCM**; chính **FCM** mới là dịch vụ đẩy tin nhắn xuống hệ điều hành Android.
- **HTTP API vs WebSocket API:** HTTP API dùng cho request-response ngắn (CRUD); WebSocket API giữ kết nối mở để server đẩy tin nhắn realtime xuống Web.
- **CloudFront vs S3:** S3 là **kho lưu trữ file** (`FrontendBucket` chứa HTML/JS/CSS tĩnh); CloudFront là **CDN & reverse proxy** đứng phía trước phân phối file từ S3 và chuyển tiếp `/api/*` vào API Gateway.
- **Private Subnet / Security Group vs NAT Gateway:** Private Subnet và Security Group **bảo vệ/cô lập Aurora** không cho bên ngoài kết nối vào; còn **NAT Gateway** chỉ làm nhiệm vụ ngược lại là cho phép Lambda bên trong Private Subnet **đi ra Internet** (đo `httpbin.org`, gọi SES, SNS/FCM, WebSocket `@connections`).

---

## Phần 4 — Các Luồng Nghiệp vụ End-to-End

### A. Luồng Xác thực & Workspace (Authentication & Workspace Flow)
1. **Tình huống:** Kỹ sư A mở Web Dashboard hoặc App Android để đăng nhập và tạo Workspace `Demo Production`.
2. **Bắt đầu:** Kỹ sư A nhập email/mật khẩu (hoặc đăng ký + nhập mã xác nhận email).
3. **Các bước xử lý:**
   - Web (`amazon-cognito-identity-js`) hoặc Android (`CognitoAuthClient` dùng `USER_PASSWORD_AUTH`) gọi thẳng tới **Amazon Cognito User Pool**.
   - Cognito trả về bộ token, trong đó **`IdToken`** được dùng làm `Bearer JWT` gửi kèm mọi API request (vì `extractAuthUser` trong backend cần cả claim `sub` lẫn `email`). Trên Android, token được mã hóa bằng **AndroidKeyStore (AES-256-GCM)** và tự làm mới bằng `RefreshToken` (`REFRESH_TOKEN_AUTH`).
   - Khi gọi `POST /api/workspaces`, request đi qua CloudFront → HTTP API (JWT Authorizer xác thực chữ ký Cognito) → `workspaceApi`.
   - `workspaceApi` gọi `ensureUser` (upsert bảng `users`), rồi trong **cùng 1 ACID transaction** chèn bản ghi vào `workspaces` và `workspace_members` với `role = 'owner'`.
   - Khi mời đồng nghiệp (`POST .../invite`), `invitationHandler` lưu `sha256(rawToken)` vào bảng `invitations` và gọi **SES** gửi email chứa link `/accept-invite?token=...`. Nếu SES từ chối gửi, lời mời bị hủy ngay.
4. **Kết quả:** Kỹ sư A thấy Workspace mới với quyền `owner`; mọi API về sau đều kiểm tra `workspace_members.role` ở server để cô lập dữ liệu giữa các Workspace.

```mermaid
sequenceDiagram
    participant U as Web / Android App
    participant Cog as Amazon Cognito
    participant API as HTTP API (JWT Auth)
    participant L as workspaceApi / invitationHandler
    participant DB as Aurora PostgreSQL
    participant SES as Amazon SES

    U->>Cog: Sign In (USER_PASSWORD_AUTH)
    Cog-->>U: IdToken (sub, email) + RefreshToken
    U->>API: POST /api/workspaces (Bearer IdToken)
    API->>L: Forward claims
    L->>DB: TX: ensureUser + INSERT workspaces + workspace_members(owner)
    DB-->>U: 201 Created (Workspace)
    U->>API: POST /api/workspaces/{id}/invite
    API->>L: Check admin/owner role
    L->>DB: INSERT invitations (sha256 token_hash)
    L->>SES: SendEmail (link /accept-invite)
```

> **Lưu ý dễ nhầm:** Quyền RBAC không nằm trong Cognito JWT, mà được tra cứu trực tiếp từ bảng `workspace_members` trong Aurora ở mỗi request, nên việc đổi role hoặc xóa thành viên khỏi Workspace có hiệu lực ngay lập tức.

---

### B. Luồng Tạo Service và Monitor
1. **Tình huống:** Admin tạo Service `Payment API` và gắn Monitor đo `https://api.payment.com/health`.
2. **Các bước xử lý:**
   - Admin điền form trên Web → `POST /api/workspaces/{id}/services` → `monitorApi` kiểm tra role `admin/owner` và lưu vào bảng `services`.
   - Admin tạo Monitor (`POST .../monitors`) với cấu hình: `httpMethod` (`GET`/`HEAD`/`POST`), `expectedStatusCodes` (`[200]`), `timeoutMs` (`1,000–15,000`), `intervalSeconds` (chỉ nhận một trong 5 mốc **`60, 180, 300, 600, 900`** giây), `failureThreshold` (`1–10`), `recoveryThreshold` (`1–10`).
   - Trước khi lưu Aurora, `validateMonitorUrl` kiểm tra **SSRF**: chặn non-`http/https`, chặn credentials trong URL, chỉ cho phép port `80, 443, 8080, 8443`, phân giải DNS và chặn mọi IP private/loopback/link-local/IMDS (`169.254.169.254`)/CGNAT/ULA/IPv4-mapped IPv6.
   - Monitor hợp lệ được lưu vào bảng `monitors` với `monitor_status = 'active'` và `next_check_at = NOW()` để sẵn sàng được quét ở chu kỳ 1 phút kế tiếp.

---

### C. Luồng Kiểm tra Sức khỏe Định kỳ (Scheduled Health Check Pipeline)

1. **Tình huống:** Hệ thống tự động kiểm tra hàng loạt Monitor đang hoạt động đúng chu kỳ mà không bỏ sót hoặc đo trùng.
2. **Các bước xử lý:**
   - **Bước 1 (Scheduler):** Mỗi **1 phút**, EventBridge Scheduler kích hoạt `healthCheckDispatcher`.
   - **Bước 2 (Dispatcher + Aurora):** `healthCheckDispatcher` mở transaction tìm tối đa 50 monitor thỏa `monitor_status = 'active' AND next_check_at <= NOW()` (và `in_flight = FALSE` hoặc lease quá 5 phút) bằng **`FOR UPDATE SKIP LOCKED`**. Nó cập nhật ngay `in_flight = TRUE`, gắn một `dispatch_lease_token` duy nhất và đẩy `next_check_at = NOW() + interval_seconds`.
   - **Bước 3 (SQS):** Dispatcher đóng gói từng batch tối đa 10 monitor gửi vào **`HealthCheckQueue`**, mỗi message chứa `{ monitorId, workspaceId, leaseToken, correlationId }`. Nếu có entry gửi SQS thất bại, Dispatcher hoàn trả `in_flight = FALSE` ngay trong DB để lượt sau quét lại.
   - **Bước 4 (Worker + External API):** `healthCheckWorker` nhận message từ SQS, kiểm tra `dispatch_lease_token` có khớp DB không (chống xử lý message cũ/trùng), kiểm tra xem Monitor có đang nằm trong `maintenance_windows` (`suppress_alerts = TRUE`) không, rồi gọi `probeHttpEndpoint`:
     - `probeHttpEndpoint` chạy lại `validateMonitorUrl`, pin IP đã kiểm tra vào `lookup` (hỗ trợ cả `opts.all = true` của Node.js 24 để chống DNS rebinding), gọi HTTP/HTTPS qua **NAT Gateway**, giới hạn timeout `<= 15s` và đọc tối đa `64 KB`.
   - **Bước 5 (Kết quả & Threshold):** Worker ghi bản ghi vào `health_check_results` (status `success` / `failure` / `timeout`, `http_status`, `response_ms`, `failure_reason`).
     - Nếu `200 OK`: `consecutive_failures` về `0`, tăng `consecutive_successes`.
     - Nếu `HTTP 500`, `timeout` hoặc lỗi mạng: tăng `consecutive_failures`. Khi `consecutive_failures >= failure_threshold` (và không bị Maintenance Window tắt cảnh báo), Worker tự mở Incident!

```mermaid
flowchart LR
    EB["EventBridge Scheduler (1m)"] --> Disp["healthCheckDispatcher"]
    Disp -->|"FOR UPDATE SKIP LOCKED + leaseToken"| DB[("Aurora: monitors")]
    Disp -->|"SendMessageBatch (10/batch)"| SQS["SQS: HealthCheckQueue"]
    SQS -->|"Retry x3 lỗi"| DLQ["SQS: HealthCheckDLQ"]
    SQS --> Work["healthCheckWorker"]
    Work -->|"HTTPS (SSRF-pinned IP) via NAT GW"| Ext["External API (e.g. Payment API)"]
    Work -->|"INSERT health_check_results & Incident"| DB
```

> **Tại sao phải qua SQS thay vì để Dispatcher tự gọi HTTP trực tiếp?** Nếu Workspace có 500 Monitor mà mỗi cái timeout 15 giây, chạy tuần tự sẽ vượt quá timeout của 1 Lambda và nghẽn lịch 1 phút. Chia qua **SQS** giúp hàng loạt `healthCheckWorker` chạy song song độc lập, lỗi ở một monitor không làm sập cả đợt quét, và message lỗi không xử lý được sẽ vào **HealthCheckDLQ**.

---

### D. Luồng Vòng đời Incident (Incident Lifecycle)
1. **Tạo Incident:**
   - **Tự động:** Khi Monitor đạt `failure_threshold`, `healthCheckWorker` chèn vào `incidents` với `ON CONFLICT DO NOTHING` trên partial unique index `idx_incidents_open_monitor` — đảm bảo 1 Monitor đang lỗi chỉ mở **1 Incident duy nhất**, không spam hàng chục Incident mỗi phút.
   - **Thủ công:** Kỹ sư (`responder` trở lên) bấm **Declare Incident** (`POST .../incidents`).
2. **Các thao tác xử lý & Phân quyền:**
   - `responder`, `admin`, `owner` có thể: **Acknowledge** (`POST .../acknowledge`, ghi `acknowledged_at` và dừng leo thang), **Assign** (`POST .../assign`), đổi trạng thái (`investigating` → `identified` → `monitoring` → `resolved`), thêm **Comment** (`@email` tạo event `INCIDENT_MENTIONED`), và đăng **Public Update**.
   - Khi chuyển sang **`resolved`** (hoặc Monitor hồi phục đủ `recovery_threshold` lần để Worker tự đóng), sự cố kết thúc — mọi cố gắng sửa trạng thái tiếp theo đều bị từ chối với `409` để bảo toàn audit trail (Incident không hỗ trợ xóa vĩnh viễn).
3. **Leo thang tự động (`maintenance.ts`):** Mỗi **5 phút**, `maintenance` quét các Incident chưa `resolved`, chưa `acknowledged_at`, chưa `escalated` đã quá `unacked_after_minutes` theo `escalation_policies` (bỏ qua nếu đang trong Maintenance Window `suppress_alerts = TRUE`), cập nhật `escalated = TRUE`, ghi `[ESCALATED]` vào `incident_events` và ghi `INCIDENT_ESCALATED` vào bảng `outbox`.

---

### E. Luồng Thông báo Đa kênh (Notification Flow)

Trong SHM, mọi sự kiện quan trọng (`INCIDENT_CREATED`, `INCIDENT_ESCALATED`, `INCIDENT_RESOLVED`, `INCIDENT_ASSIGNED`, `INCIDENT_MENTIONED`, `MONITOR_STATUS_CHANGED`, `REPORT_GENERATED`) **không gửi trực tiếp từ API**, mà đi qua **Transactional Outbox**:

```mermaid
flowchart TB
    ApiOrWorker["incidentApi / healthCheckWorker / maintenance / reportGenerator"] -->|"1 TX: Ghi sự kiện"| Outbox[("Aurora: outbox")]
    EB["EventBridge (1m)"] --> Pub["outboxPublisher"]
    Outbox --> Pub
    Pub -->|"Publish + event_type attr"| Topic["SNS: DomainEventsTopic"]
    Topic --> IngestQ["SQS: NotifIngestQueue (+ DLQ)"]
    Topic --> AuditQ["SQS: AuditQueue → auditConsumer"]
    Topic --> SumQ["SQS: SummaryQueue → summaryConsumer"]
    IngestQ --> Persister["notificationPersister"]
    Persister -->|"1 TX: notifications + notification_deliveries"| DB[("Aurora")]
    Persister --> WsQ["SQS: WsDeliveryQueue"] --> WsB["wsBroadcaster"] --> WsApi["WebSocket API → Browser"]
    Persister --> EmQ["SQS: EmailDeliveryQueue"] --> EmS["emailSender"] --> SES["Amazon SES → Gmail"]
    Persister --> PuQ["SQS: PushDeliveryQueue"] --> PuS["pushSender"] --> SNSApp["SNS Platform App → FCM → Android"]
```

- **Chi tiết từng kênh:**
  - **Database & Outbox:** `outboxPublisher` (chạy `rate(1 minute)`) đọc `outbox` và phát lên `DomainEventsTopic` (SNS). `notificationPersister` tạo bản ghi `notifications` (để Web/Android xem lại và đánh dấu đã đọc) cùng các bản ghi `notification_deliveries` tương ứng theo `notification_preferences` (`ws_enabled`, `email_enabled`, `push_enabled`) của từng user.
  - **WebSocket:** `wsBroadcaster` lấy danh sách `connection_id` của user từ `ws_connections` và gọi `PostToConnection` lên WebSocket API; nếu gặp `410 Gone` thì tự xóa connection chết.
  - **SES (Email):** `emailSender` bỏ qua các địa chỉ có `email_bounced = TRUE` và gửi email qua **Amazon SES** kèm `ConfigurationSetName` (bounce/complaint sẽ đi qua `SesBounceTopic` → `SesBounceQueue` → `bounceHandler`).
  - **SNS → FCM (Android Push):** `pushSender` đọc `endpoint_arn` từ `device_tokens` và publish payload chuẩn `fcmV1Message` lên **SNS Platform Application (`shm-android-dev`)**, SNS chuyển tới **FCM HTTP v1** để đẩy xuống điện thoại. Nếu SNS/FCM trả `EndpointDisabled` hoặc `UNREGISTERED`, `pushSender` đánh dấu `is_active = FALSE`.
- **Phân biệt rõ:** `SQS` là hàng đợi xếp việc cho các Lambda đọc dần; `SNS` là bộ phát tán sự kiện (fan-out sang nhiều queue như Ingest/Audit/Summary) và là cầu nối tới FCM; `DLQ` giữ message chết sau khi vượt ngưỡng retry. Ngoài ra, `invitationHandler` gọi thẳng **SES** khi gửi email mời thành viên (không đi qua `outbox`).

---

### F. Luồng Phản hồi Sự cố trên Web & Android (Incident Response Flow)
1. Khi **Responder** mở Incident trên Web hoặc trên App Android (`IncidentDetailActivity`) và bấm **Acknowledge**, **Post Comment**, hoặc **Resolve**, ứng dụng gửi `POST .../acknowledge`, `POST .../comments`, hoặc `PATCH .../status` (kèm `IdToken`) qua **HTTP API**.
2. Lambda `incidentApi` kiểm tra role (`>= responder`), cập nhật bảng `incidents`, chèn bản ghi lịch sử vào `incident_events` / `incident_comments`, và ghi sự kiện tương ứng vào `outbox` (trừ comment không `@mention`).
3. Trên Web, `App.tsx` duy trì kết nối WebSocket (`POST /api/ws/ticket` → `WSS`) để khi `wsBroadcaster` đẩy thông báo mới xuống, badge chuông và dữ liệu Dashboard/Notifications tự cập nhật; chi tiết Incident cũng tự làm mới định kỳ khi đang mở.

---

### G. Luồng Tạo và Tải Báo cáo Độ tin cậy (Report Generation Flow)
1. **Theo yêu cầu (`POST .../reports`):** `reportApi` tạo bản ghi trong `report_runs` (`status = 'pending'`) và đẩy `{ reportId, workspaceId }` vào **`ReportQueue`** (kèm cơ chế phục hồi `enqueued_at` nếu enqueue nhanh bị lỗi).
2. **Theo lịch (`ReportScheduleSweep` — `rate(5 minutes)`):** EventBridge gọi `reportGenerator` ở chế độ `mode: "schedule"` để quét các `scheduled_reports` đến hạn `next_run_at`, tạo `report_runs` mới và đẩy vào `ReportQueue`.
3. **Xử lý & Lưu S3:** `reportGenerator` giữ DB lease 5 phút (trong `VisibilityTimeout: 720s` của SQS), truy vấn `health_check_results` và `incidents` để tính `uptimePct`, `avgResponseMs`, `p95ResponseMs`, `downtimeMinutes` (gộp các khoảng trùng nhau), `MTTA`, `MTTR`, ghi stream file `.csv` hoặc `.xlsx` (2 sheet: `Summary` và `Checks`) ra `/tmp`, upload lên **`ReportsBucket`**, cập nhật `status = 'completed'`, dọn `/tmp` trong `finally`, và ghi `REPORT_GENERATED` vào `outbox`.
4. **Tải về / Xóa:** Khi bấm Download (`GET .../download`), `reportApi` tạo **S3 Presigned GET URL** có hạn 5 phút để trình duyệt tải trực tiếp từ S3; khi bấm Delete (`DELETE .../reports/{reportId}`), `reportApi` xóa bản ghi DB và xóa luôn object trên S3.

---

### H. Luồng Quan sát & Hạ tầng (Monitoring & Infrastructure Flow)
- **CloudWatch Logs & EMF:** Các Lambda ghi JSON log ra CloudWatch qua `logger.ts` (tự che các trường nhạy cảm như `Authorization`, `ticket`, `token`, `password`); `healthCheckWorker` và `reportGenerator` phát EMF metrics (`HealthCheckLatencyMs`, `HealthCheckFailures`, `ReportsGenerated`) vào namespace `SHM/Platform`.
- **Secrets Manager & VPC:** Các Lambda cần kết nối database hoặc FCM nằm trong **Private Subnets** với `LambdaSecurityGroup`; Aurora nằm trong `AuroraSecurityGroup` chỉ mở cổng `5432` cho `LambdaSecurityGroup`. Mọi thông số nhạy cảm được đọc từ Secrets Manager, còn kết nối ra Internet đi qua **NAT Gateway**.

---

## Phần 5 — Tổng hợp Sơ đồ Kiến trúc Tổng thể

```mermaid
flowchart TB
    Web["React + Vite Web (S3 + CloudFront)"] -->|"HTTPS /api/*"| HttpApi["API Gateway HTTP API v2"]
    Web <-->|"WSS"| WsApi["API Gateway WebSocket API"]
    Android["Android App (com.shm.responder)"] -->|"HTTPS /api/*"| HttpApi
    Web & Android -->|Auth| Cognito["Amazon Cognito"]

    HttpApi --> ApiL["API Lambdas (workspace, monitor, incident, report, notification, statusPage)"]
    WsApi --> WsL["WS Lambdas (wsAuthorizer, wsConnect, wsDisconnect)"]

    EB["EventBridge Scheduler"] -->|"1m"| Disp["healthCheckDispatcher"]
    EB -->|"1m"| Pub["outboxPublisher"]
    EB -->|"5m"| Maint["maintenance"]
    EB -->|"5m"| RepGen["reportGenerator"]

    Disp --> HCQ["HealthCheckQueue (+ DLQ)"] --> Worker["healthCheckWorker"]
    Worker -->|"NAT GW"| Ext["External APIs"]

    Pub --> SNS["SNS DomainEventsTopic"] --> IngestQ["NotifIngestQueue (+ DLQ)"] --> Persister["notificationPersister"]
    Persister --> DelivQ["Ws / Email / Push Delivery Queues"]
    DelivQ --> Senders["wsBroadcaster / emailSender / pushSender"]
    Senders --> WsApi
    Senders --> SES["Amazon SES"]
    Senders --> SNSApp["SNS Platform App → FCM"] --> Android

    ApiL & Worker & Maint & Persister & RepGen --> Aurora[("Aurora PostgreSQL Serverless v2")]
    ApiL & RepGen --> S3Rep["S3 ReportsBucket"]
```

---

## Phần 6 — Hướng dẫn Vận hành & Đọc Log trên CloudWatch

Khi hệ thống gặp sự cố, kỹ sư vận hành thực hiện theo trình tự sau:
1. **Tìm log của một Lambda cụ thể:** Mở **CloudWatch → Log groups** (ví dụ `/aws/lambda/shm-health-check-worker-dev`, `/aws/lambda/shm-push-sender-dev`, `/aws/lambda/shm-maintenance-dev`). Mỗi dòng log từ `logger.ts` có dạng JSON chứa các trường ngữ cảnh phù hợp với handler đó (như `level`, `message`, `workspaceId`, `monitorId`, `incidentId`, `deliveryId`, `errorName`, `errorMessage`).
2. **Phân biệt Lambda bị crash vs External API trả `HTTP 500`:**
   - Nếu API đích (ví dụ `httpbin.org/status/500`) trả `500`, `healthCheckWorker` **vẫn chạy thành công** (`END`/`REPORT` bình thường, không ném unhandled error), ghi `status = 'failure'` vào `health_check_results`, phát metric `HealthCheckFailures`, và `HealthCheckDLQ` vẫn bằng **`0`**.
   - Ngược lại, nếu Worker bị lỗi hạ tầng (mất kết nối DB, lỗi quyền IAM như `AuthorizationErrorException`), log sẽ xuất `"level": "ERROR"`, SQS retry theo `maxReceiveCount`, và nếu tiếp tục lỗi sẽ rơi vào **DLQ**.
3. **Truy vết bằng Logs Insights:** Sử dụng các câu query mẫu tại [CLOUDWATCH_INSIGHTS_QUERIES.md](CLOUDWATCH_INSIGHTS_QUERIES.md) để lọc theo `correlationId`, tìm `SSRF_BLOCKED`, hoặc kiểm tra lỗi của kênh WS/Email/Push.
4. **Phạm vi truyền `correlationId` thực tế trong code:** HTTP API handlers nhận `X-Correlation-Id` từ header (hoặc tự sinh UUID), truyền `correlationId` vào `outbox.payload` khi tạo/leo thang sự cố, và `healthCheckDispatcher` sinh `correlationId` truyền vào từng message `HealthCheckQueue` cho `healthCheckWorker`. Các channel worker phía sau (`wsBroadcaster`, `emailSender`, `pushSender`) hiện log theo `deliveryId` và `userId` chứ chưa truyền nối tiếp `correlationId` từ HTTP request ban đầu.
5. **Theo dõi Dashboard & Alarms:** Mở CloudWatch Dashboard **`SHM-Operations-dev`** để xem 4 nhóm chỉ số (Lambda Errors/Throttles, SQS Age & DLQ Depth, Aurora Connections & ACU, SHM EMF Metrics) và kiểm tra CloudWatch Alarms.

---

## Phần 7 — Trạng thái Triển khai & Kiểm thử Thực tế

| Hạng mục / Luồng | Implemented | Deployed | Tested | Verified (Môi trường thật) | Chi tiết & Giới hạn |
|---|---|---|---|---|---|
| **Backend Unit Tests (`npm --prefix backend test`)** | Có | — | **20/20 PASS** | — | Chạy với mock `PoolLike` (không dùng PostgreSQL thật); bao phủ RBAC, SSRF, lease fencing, escalation, report export, SAM/SQL invariants. |
| **Frontend Build (`npm --prefix frontend run build`)** | Có | Đã deploy S3/CF (bản trước) | **PASS** | Đã chạy live trên CloudFront | Các nút mới thêm (`Mark All Read`, `Cancel Invite`, `Delete Report/Policy`, nút `Resolve` nhanh, phân trang) đã build cục bộ và chờ lần sync S3/CF tiếp theo. |
| **Hạ tầng 3 Stacks + Aurora Express (`ap-southeast-2`)** | Có | **Deployed** | Đã validate SAM | **Verified Live** | `shm-network-dev`, `shm-database-dev`, `shm-aurora-dev`, `service-health-monitor-dev` hoạt động thực tế. |
| **Auth, Workspace & RBAC (`A`)** | Có | **Deployed** | PASS | **Verified Live** | Đã kiểm chứng Cognito signup/verify/login, tạo Workspace, cô lập tài khoản, và mời thành viên qua SES (địa chỉ đã verify). |
| **Monitoring Engine & SSRF (`B`)** | Có | **Deployed** | PASS | **Verified Live** | Đã test thực tế `httpbin.org/status/200` (`Up`), `500` (`Failure`), chặn SSRF, Pause/Resume, và DLQ = `0`. |
| **Incident Lifecycle & Escalation (`C`)** | Có | **Deployed** | PASS | **Verified (một phần)** | Acknowledge, Assign, Comment (`@mention`), Resolve đã verify live. Bản sửa SQL `JOIN LATERAL` cho `maintenance.ts` (escalation) và `Delete Policy` đã pass unit test và chờ deploy SAM để xác nhận live. |
| **WebSocket, SES Email & Android Push (`E`)** | Có | **Deployed** | PASS | **Verified Live** | WebSocket (`WS: Live`) đẩy thông báo theo chu kỳ Outbox 1m; SES gửi được tới email đã verify (giới hạn **SES Sandbox**); **Android Push Notification đã xác nhận nổ thành công trên điện thoại Android thật** (chức năng deep-link khi chạm notification hoặc test lại sau khi cập nhật app vẫn cần người dùng thao tác trực tiếp trên thiết bị). |
| **Public Status Page & Reports (`D`)** | Có | **Deployed** | PASS | **Verified Live** | `/status/:slug` hoạt động không cần login; xuất & tải file CSV/XLSX từ S3 Presigned URL thành công. |

---

## Ghi chú lịch sử — Thử nghiệm Xử lý File Serverless (Legacy)

Trước khi xây dựng SHM, repository này từng thực hiện dự án thử nghiệm **`lambda-file-processing-api`** (Phase 1–6) cho bài toán xử lý file Excel (`.xlsx`) trên AWS Serverless (S3 Presigned URL, `file_jobs`, SQS/DLQ, SNS Fan-out, Lambda Layer, và L1/L2 ElastiCache Redis). Dự án đó hoàn toàn tách biệt với SHM và toàn bộ báo cáo gốc được lưu giữ tại `docs/LEGACY_FILE_PROCESSING_EXPERIMENTS.md`.
