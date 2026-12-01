# Service Health & Incident Management Platform (SHM) + Baseline Serverless Repo

> **Live Deployment (`ap-southeast-2`, Account `963348789774`):**
> - **Web App (CloudFront SPA + `/api/*`):** https://d2fot19x1jnhff.cloudfront.net
> - **HTTP API (Direct):** https://1yr7i7fzsk.execute-api.ap-southeast-2.amazonaws.com
> - **WebSocket API:** wss://xxwle5tem9.execute-api.ap-southeast-2.amazonaws.com/dev
> - **Cognito User Pool:** `ap-southeast-2_C9gL8d7oB` · **Client ID:** `4asn9au63bobbthj5tv02qm0so`
> - **Android Responder (`com.shm.responder`):** Built with Firebase (`android/app/google-services.json`, ignored by Git) and wired to SNS Platform Application `arn:aws:sns:ap-southeast-2:963348789774:app/GCM/shm-android-dev`.
> - **Full Deployment & Teardown Guide:** See [docs/DEPLOYMENT_AND_TEARDOWN_RUNBOOK.md](docs/DEPLOYMENT_AND_TEARDOWN_RUNBOOK.md) (remember to tear down NAT Gateway / Aurora when not actively testing to avoid ongoing charges).

---

# AWS Serverless File Processing System (`lambda-file-processing-api`)

> Hệ thống xử lý file Excel (`.xlsx`) bất đồng bộ trên AWS Serverless, được xây dựng với **Node.js 24 (`nodejs24.x`)** và **TypeScript**.  
> **Mục tiêu:** Giải quyết bài toán upload, phân tích, lưu trữ có cấu trúc, xử lý lại job lỗi, phân phối sự kiện đa consumer, bảo trì tự động và tối ưu đọc dữ liệu bằng cache đa tầng trên kiến trúc Serverless.

---

## 1. Tổng quan Dự án

Khi xử lý file Excel trực tiếp qua API Gateway và Lambda đồng bộ, hệ thống gặp giới hạn cứng ở **~4.50 MiB** dung lượng file thô do chi phí mã hóa Base64 (+33.3%) làm payload vượt ngưỡng `6 MiB` của Lambda `RequestResponse`.

Dự án này triển khai một hệ thống hoàn chỉnh để vượt qua giới hạn đó và vận hành các luồng xử lý dữ liệu tin cậy trên AWS (`ap-southeast-2`):

- **Upload & xử lý bất đồng bộ:** Client upload file trực tiếp lên **Amazon S3** thông qua Presigned PUT URL; S3 Event tự động kích hoạt Lambda đọc file, parse dữ liệu và lưu vào **Amazon RDS for PostgreSQL** trong ACID transaction.
- **Truy vấn nhanh & đa tầng cache:** Client tra cứu trạng thái job và dữ liệu phân trang qua API Gateway; metadata được phục vụ qua **L1 Container Cache** và **L2 ElastiCache Redis**, tự động fallback về PostgreSQL khi Redis gián đoạn.
- **Xử lý lại job lỗi:** Các job `failed` hoặc `timeout` có thể được đưa vào hàng đợi **Amazon SQS** kèm **Dead-Letter Queue (DLQ)** để thử lại có kiểm soát.
- **Phân phối sự kiện độc lập:** Sử dụng **Transactional Outbox** kết hợp **Amazon SNS → SQS Fan-out** để tách biệt việc ghi nhật ký kiểm toán (`audit_logs`) và tổng hợp báo cáo ngày (`daily_summaries`).
- **Tự động bảo trì & phục hồi:** **EventBridge Scheduler** định kỳ dọn dẹp log cũ, đánh dấu các job bị treo quá 1 giờ và gửi lại các outbox event chưa publish được.
- **Tái sử dụng mã nguồn:** **AWS Lambda Layer** đóng gói thư viện `pg` và các module hạ tầng dùng chung cho toàn bộ các hàm xử lý chính.

> **Lưu ý về baseline đồng bộ:** Các endpoint thử nghiệm ban đầu (`POST /upload-excel`, `GET /generate-excel` và Function URL streaming) vẫn được giữ lại làm cơ sở đối chứng về giới hạn payload và response streaming, tách biệt với luồng xử lý bất đồng bộ chính qua S3.

---

## 2. Kiến trúc Hệ thống

Sơ đồ dưới đây mô tả kiến trúc thực tế đã triển khai trên AWS (`ap-southeast-2`):

```mermaid
flowchart TB
    Client["Client / cURL"]

    subgraph API["Cổng Giao tiếp Công khai"]
        APIGW["API Gateway HTTP API v2"]
        FURL["Lambda Function URLs (Baseline Sync / Stream)"]
    end

    subgraph SyncBaseline["Baseline Đồng bộ & Streaming"]
        LHealth["health / info"]
        LUploadSync["upload-excel (RAM, <= 4.5 MiB)"]
        LGen["generate-excel / stream (<= 190 MiB)"]
    end

    subgraph UploadAndProcess["1. Upload Trực tiếp & Xử lý S3"]
        LUploadS3["Lambda: upload-to-s3"]
        S3In["Amazon S3: input/{fileId}/original.xlsx"]
        LS3Proc["Lambda: s3-processor"]
        S3Out["Amazon S3: processed/{fileId}/result.xlsx"]
    end

    subgraph Reprocess["2. Xử lý lại Job Lỗi (SQS + DLQ)"]
        LJobProd["Lambda: job-producer"]
        SQSJobs["SQS: jobs (Visibility 900s)"]
        SQSDLQ["SQS: jobs-dlq (maxReceiveCount = 3)"]
        LJobCons["Lambda: job-consumer"]
    end

    subgraph QueryAndCache["3. Truy vấn & Cache Đa tầng"]
        LQuery["Lambda: file-query"]
        L1["L1: Container Cache (In-Memory, TTL 30s)"]
        L2["L2: ElastiCache Redis (cache.t4g.micro)"]
    end

    subgraph FanOut["4. Phân phối Sự kiện (Outbox + SNS Fan-out)"]
        SNS["SNS Topic: file-processed"]
        SQSAudit["SQS: audit-queue (processed, failed)"]
        SQSSummary["SQS: summary-queue (only processed)"]
        LAudit["Lambda: audit-consumer"]
        LSummary["Lambda: summary-consumer"]
    end

    subgraph Maintenance["5. Bảo trì & Phục hồi Định kỳ"]
        EB["EventBridge Scheduler (daily + 5m rate)"]
        LMaint["Lambda: maintenance"]
    end

    subgraph Storage["Tầng Lưu trữ Chính"]
        RDS[("RDS PostgreSQL (file_jobs, file_records, processing_jobs, outbox, audit_logs, daily_summaries, consumer_processed_events)")]
    end

    Layer["Lambda Layer: common-layer (Shared Code: pg, pg-helper, logger, response-builder)"]

    Client -->|HTTP Request| APIGW
    Client -->|Direct Benchmark| FURL
    Client -->|PUT Presigned URL| S3In

    APIGW --> LHealth
    APIGW --> LUploadSync
    APIGW --> LGen
    FURL --> LUploadSync
    FURL --> LGen

    APIGW -->|"POST /upload-to-s3"| LUploadS3
    LUploadS3 -->|INSERT pending| RDS
    LUploadS3 -.->|Trả Presigned URL| Client

    S3In -->|"S3 ObjectCreated Event"| LS3Proc
    LS3Proc -->|Ghi result.xlsx| S3Out
    LS3Proc -->|Transaction: records + outbox| RDS

    APIGW -->|"POST /process-job"| LJobProd
    LJobProd -->|Check & enqueue| RDS
    LJobProd --> SQSJobs
    SQSJobs -->|Retry x3 lỗi| SQSDLQ
    SQSJobs --> LJobCons
    LJobCons -->|Đọc/Ghi file| S3In
    LJobCons -->|Ghi result.xlsx| S3Out
    LJobCons -->|Transaction: records + outbox| RDS

    APIGW -->|"GET /file/{id}, /rows"| LQuery
    LQuery -->|"1. Check L1"| L1
    LQuery -->|"2. Miss L1 -> Check L2"| L2
    LQuery -->|"3. Miss L2 / /rows / Fallback"| RDS

    LS3Proc -->|Publish Outbox| SNS
    LJobCons -->|Publish Outbox| SNS
    SNS -->|"Filter: processed, failed"| SQSAudit
    SNS -->|"Filter: processed"| SQSSummary
    SQSAudit --> LAudit
    SQSSummary --> LSummary
    LAudit -->|INSERT audit_logs| RDS
    LSummary -->|UPSERT daily_summaries| RDS

    EB -->|"Cron 01:00 UTC & Rate 5m"| LMaint
    LMaint -->|"Dọn log, Timeout stuck jobs, Retry outbox"| RDS
    LMaint -->|Retry Outbox| SNS

    Layer -.->|Attach vào 8 VPC Lambdas| UploadAndProcess
    Layer -.->|Attach| Reprocess
    Layer -.->|Attach| QueryAndCache
    Layer -.->|Attach| FanOut
    Layer -.->|Attach| Maintenance

    classDef client fill:#e0f2fe,stroke:#0284c7,color:#0f172a
    classDef gw fill:#fef3c7,stroke:#d97706,color:#0f172a
    classDef fn fill:#ede9fe,stroke:#7c3aed,color:#0f172a
    classDef queue fill:#fce7f3,stroke:#db2777,color:#0f172a
    classDef store fill:#dcfce7,stroke:#16a34a,color:#0f172a
    classDef cache fill:#ffedd5,stroke:#ea580c,color:#0f172a
    classDef layer fill:#f1f5f9,stroke:#475569,stroke-dasharray: 5 5,color:#0f172a

    class Client client
    class APIGW,FURL gw
    class LHealth,LUploadSync,LGen,LUploadS3,LS3Proc,LJobProd,LJobCons,LQuery,LAudit,LSummary,LMaint fn
    class SQSJobs,SQSDLQ,SNS,SQSAudit,SQSSummary,EB queue
    class S3In,S3Out,RDS store
    class L1,L2 cache
    class Layer layer
```

---

## 3. Các Luồng Xử lý Chính

### 1. Upload và Xử lý Excel Bất đồng bộ

- **Mục đích:** Cho phép client upload file Excel dung lượng lớn vượt trần 4.50 MiB của API Gateway và xử lý hoàn toàn bất đồng bộ với tính toàn vẹn dữ liệu ACID.
- **Luồng hoạt động:**
  1. Client gọi `POST /upload-to-s3`. Lambda `upload-to-s3` tạo bản ghi `file_jobs` (`status = 'pending'`) trong PostgreSQL và trả về S3 Presigned PUT URL (hiệu lực 300 giây) trỏ tới `input/{fileId}/original.xlsx`.
  2. Client dùng URL này `PUT` file trực tiếp lên S3, không đi qua API Gateway hay Lambda.
  3. S3 phát sự kiện `ObjectCreated` (lọc theo `prefix: input/`, `suffix: .xlsx`) kích hoạt Lambda `s3-processor` trong VPC.
  4. `s3-processor` thực hiện atomic claim job (`pending` → `processing`), tải file từ S3, parse từng dòng và ghi hàng loạt vào bảng `file_records` trong một PostgreSQL transaction, tạo file kết quả `processed/{fileId}/result.xlsx` trên S3, rồi cập nhật trạng thái job thành `processed` (kèm ghi bản ghi `outbox` nếu bật SNS).
- **Kết quả:** File gốc và file đã xử lý được lưu tách biệt trên S3 (tránh lặp vô hạn S3 Event); toàn bộ dữ liệu dòng và trạng thái job được lưu nhất quán trong PostgreSQL.

### 2. Truy vấn Trạng thái File và Dữ liệu

- **Mục đích:** Giúp client kiểm tra tiến độ xử lý của một file bất kỳ và lấy dữ liệu các dòng Excel đã parse theo từng trang.
- **Luồng hoạt động:**
  1. Client gọi `GET /file/{id}` để xem metadata và trạng thái (`pending`, `processing`, `uploading`, `processed`, `failed`, `timeout`). Lambda `file-query` kiểm tra tuần tự **L1 Container Cache** → **L2 ElastiCache Redis** → **PostgreSQL**.
  2. Client gọi `GET /file/{id}/rows?limit=...&offset=...` để lấy dữ liệu các dòng đã lưu. Đường dẫn này luôn truy vấn trực tiếp từ PostgreSQL (`file_records`), không lưu vào cache.
- **Kết quả:** Tra cứu trạng thái file thường xuyên đạt độ trễ 0–2 ms khi trúng cache, trong khi dữ liệu chi tiết theo trang luôn phản ánh chính xác trạng thái mới nhất từ cơ sở dữ liệu.

### 3. Xử lý lại Job Lỗi với SQS và DLQ

- **Mục đích:** Cho phép kích hoạt xử lý lại một file đã thất bại (`failed`) hoặc quá thời gian (`timeout`) mà không cần client upload lại file, đồng thời cô lập các lỗi không thể tự phục hồi.
- **Luồng hoạt động:**
  1. Client gửi yêu cầu `POST /process-job` kèm `fileId`. Lambda `job-producer` kiểm tra điều kiện hợp lệ (trả `404` nếu không tồn tại, `409 Conflict` nếu job đang chạy hoặc đã xong), chuyển trạng thái về `pending`, đẩy message vào hàng đợi SQS `lambda-file-api-jobs` và trả `202 Accepted` ngay lập tức.
  2. Lambda `job-consumer` nhận từng message (`BatchSize = 1`), dùng bảng `processing_jobs` để theo dõi số lần thử và tránh xử lý trùng lặp, sau đó tái sử dụng logic xử lý Excel chung (`processExcelFile`) để parse lại file từ S3.
  3. Nếu gặp lỗi dữ liệu hỏng vĩnh viễn (terminal error như `NoSuchKey` hoặc file sai định dạng ZIP/OpenXML), consumer ghi nhận `failed` và xác nhận hoàn tất message để không retry vô ích. Nếu gặp lỗi tạm thời (transient error như lỗi mạng/DB), consumer ném lỗi để SQS thử lại tối đa `3` lần trước khi chuyển message sang Dead-Letter Queue (`lambda-file-api-jobs-dlq`).
- **Kết quả:** Quá trình tiếp nhận yêu cầu được tách khỏi xử lý nặng, lỗi tạm thời được tự động thử lại và lỗi dai dẳng được cô lập vào DLQ để kiểm tra riêng.

### 4. Phân phối Sự kiện qua SNS và Các Consumer Độc lập

- **Mục đích:** Thông báo kết quả xử lý file cho nhiều hệ thống vệ tinh khác nhau mà không làm chậm hoặc gây lỗi chéo lên luồng xử lý file chính.
- **Luồng hoạt động:**
  1. Trong cùng transaction cập nhật `file_jobs` thành `processed` hoặc `failed`, `s3-processor` (hoặc `job-consumer`) chèn một bản ghi sự kiện (`FILE_PROCESSED` hoặc `FILE_FAILED`) vào bảng `outbox` với trạng thái `pending`.
  2. Sau khi transaction commit, Lambda gọi `sns.publish()` (sử dụng cơ chế fenced lease) để gửi sự kiện lên SNS Topic `lambda-file-api-file-processed`. Nếu SNS gặp sự cố, trạng thái `processed` của file vẫn được giữ nguyên và bản ghi `outbox` ở lại `pending` để luồng recovery xử lý sau.
  3. SNS phân phối sự kiện dựa trên Filter Policy tới hai SQS queue độc lập:
     - `audit-queue` (nhận cả `processed` và `failed`) → `audit-consumer` ghi nhật ký vào bảng `audit_logs`.
     - `summary-queue` (chỉ nhận `processed`) → `summary-consumer` cộng dồn số lượt chạy và tổng số dòng vào bảng `daily_summaries`.
  4. Cả hai consumer đều ghi khóa `(consumer_name, event_id)` vào bảng `consumer_processed_events` trong cùng transaction để chống xử lý trùng lặp.
- **Kết quả:** Tách rời hoàn toàn bước xử lý Excel khỏi bước ghi audit và thống kê; `outbox.status = 'published'` xác nhận SNS đã tiếp nhận sự kiện, còn việc cập nhật database do từng consumer đảm nhiệm độc lập.

### 5. Bảo trì Định kỳ và Phục hồi Outbox

- **Mục đích:** Tự động dọn dẹp dữ liệu lịch sử, phát hiện các job bị treo giữa chừng và đảm bảo không có sự kiện `outbox` nào bị bỏ sót khi SNS gián đoạn tạm thời.
- **Luồng hoạt động:**
  1. **EventBridge Scheduler** kích hoạt Lambda `maintenance` theo hai lịch trình độc lập (múi giờ UTC):
     - **Hằng ngày (`01:00 UTC` — `mode: daily`):** Xóa các bản ghi `audit_logs` cũ hơn 30 ngày theo từng batch an toàn (`LIMIT 1000`) và ghi lại dấu vết `MAINTENANCE_RUN`.
     - **Mỗi 5 phút (`rate(5 minutes)` — `mode: recovery`):** Quét các `file_jobs` bị treo ở trạng thái `processing` hoặc `uploading` quá 1 giờ để chuyển sang `timeout` (kèm phát sự kiện `FILE_FAILED` vào outbox); đồng thời tìm các bản ghi `outbox` còn `pending` quá 5 phút bằng `FOR UPDATE SKIP LOCKED` + `lease_token` để gửi lại lên SNS (tối đa ngưỡng `attempts >= 3` sẽ chuyển `failed`).
- **Kết quả:** Hệ thống tự phục hồi các trạng thái treo và giao lại các sự kiện bị lỡ mà không cần can thiệp thủ công.

### 6. Chia sẻ Mã nguồn và Kiến trúc Cache

- **Mục đích:** Giảm dung lượng gói deploy của các Lambda functions, thống nhất mã nguồn hạ tầng dùng chung và tăng tốc độ phản hồi cho API đọc dữ liệu.
- **Luồng hoạt động:**
  1. **Lambda Layer (`lambda-file-api-common`):** Đóng gói thư viện `pg` (13 packages trong cây phụ thuộc) và 3 module dùng chung (`pg-helper`, `logger`, `response-builder`) vào một Layer duy nhất (`164K`) gắn cho 8 Lambda functions trong VPC. Layer chỉ chia sẻ mã nguồn tĩnh lúc khởi tạo container, không dùng để chia sẻ bộ nhớ runtime.
  2. **L1 Container Cache:** Trong `file-query`, mỗi execution environment giữ một `Map` trong RAM (tối đa 500 keys, TTL 30 giây, cơ chế LRU). Các request kế tiếp vào cùng container sẽ trả về ngay với độ trễ ~0–1 ms, nhưng dữ liệu không chia sẻ sang container khác và mất khi container bị thu hồi.
  3. **L2 ElastiCache Redis:** Cụm Redis (`cache.t4g.micro`) đóng vai trò cache dùng chung giữa tất cả các Lambda container đồng thời (TTL 30 giây, `connectTimeout = 1000 ms`, `commandTimeout = 500 ms`). Khi Redis gặp sự cố hoặc timeout, `file-query` tự động fallback sang đọc trực tiếp từ PostgreSQL.
- **Kết quả:** Giảm thời gian phản hồi đọc metadata từ `779 ms` (cold DB miss) xuống `1–2 ms` qua L2 Redis và `0–1 ms` qua L1 Container Cache.

---

## 4. Công nghệ Sử dụng

| Nhóm | Dịch vụ / Công nghệ | Vai trò trong Hệ thống |
|---|---|---|
| **Runtime & Ngôn ngữ** | Node.js 24 (`nodejs24.x`), TypeScript | Môi trường thực thi và ngôn ngữ phát triển toàn bộ handlers/scripts |
| **API & Compute** | API Gateway HTTP API (v2), AWS Lambda, Function URLs | Định tuyến REST endpoints, thực thi logic xử lý và đối chứng streaming |
| **Lưu trữ File** | Amazon S3 | Lưu file gốc (`input/`), file kết quả (`processed/`) và phát S3 Event |
| **Cơ sở dữ liệu** | Amazon RDS for PostgreSQL (`db.t3.micro`) | Lưu trạng thái job, dữ liệu Excel, outbox, audit logs, summaries, dedup |
| **Bảo mật & Mạng** | VPC, Security Groups, VPC Endpoints, Secrets Manager | Cô lập RDS/Redis trong Private Subnet, kết nối S3/Secrets/SQS/SNS không cần NAT Gateway |
| **Hàng đợi & Sự kiện** | Amazon SQS (+ DLQ), Amazon SNS | Reprocessing bất đồng bộ, cô lập lỗi và fan-out sự kiện theo Filter Policy |
| **Lập lịch** | EventBridge Scheduler | Tự động chạy bảo trì hằng ngày và phục hồi outbox/stuck jobs mỗi 5 phút |
| **Chia sẻ mã & Cache** | AWS Lambda Layer, In-Memory Map, ElastiCache Redis (`cache.t4g.micro`) | Tái sử dụng thư viện `pg`/helpers và tăng tốc đọc metadata theo mô hình L1/L2 |
| **Giám sát** | Amazon CloudWatch Logs | Thu thập structured JSON logs từ API Gateway và toàn bộ Lambda functions |

---

## 5. Kết quả Triển khai và Kiểm thử

Toàn bộ kiến trúc đã được triển khai trên AWS region **`ap-southeast-2`** (Account `963348789774`) và kiểm chứng thông qua cả **6 bộ kiểm thử cục bộ** lẫn **kiểm thử thực tế trên AWS**:

| Hạng mục | Đã xác minh thực tế trên AWS | Kiểm chứng bổ sung qua Local Test Suite |
|---|---|---|
| **Giới hạn Upload & Streaming** | 21/21 test cases PASS; xác định trần ~4.50 MiB Base64, memory scaling 10.04× (128 → 1024 MB), streaming tới 190 MiB | `npm run test:local` (4/4 PASS) |
| **Upload S3 & Lưu PostgreSQL** | Schema 7 bảng áp dụng qua `db-init`; upload `medium-1000rows.xlsx` qua Presigned URL → `s3-processor` xử lý 1,000 rows thành công | `npm run test:phase2` (8/8 PASS — bao gồm concurrent duplicate event, transaction rollback, loop guard) |
| **Reprocess qua SQS & DLQ** | `POST /process-job` đẩy job vào SQS qua VPC Endpoint; `job-consumer` xử lý lỗi terminal sạch và giữ `DLQ = 0` | `npm run test:phase3` (5/5 PASS — bao gồm retry 3 lần đẩy vào DLQ, redrive và stale claim 180s) |
| **Outbox & SNS Fan-out** | Outbox + SNS VPC Endpoint hoạt động end-to-end (`notificationStatus: "published"` trên file 1,000 rows) | `npm run test:phase4` (5/5 PASS — bao gồm filter policy `FILE_FAILED`, consumer dedup, failure isolation) |
| **Scheduler & Phục hồi** | Hai lịch trình `daily-maintenance` và `outbox-recovery` ở trạng thái `ENABLED`; manual invoke `maintenance` kết nối thành công RDS trong VPC | `npm run test:phase5` (4/4 PASS — bao gồm xóa log > 30 ngày, timeout job > 1h, fenced lease retry) |
| **Lambda Layer & Cache L1/L2** | Layer `lambda-file-api-common:1` (164K) gắn 8 Lambdas; đo `GET /file/{id}` thực tế: DB miss `779 ms` → L2 Redis `1–2 ms` → L1 Container `0–1 ms` | `npm run test:phase6` (6/6 PASS + L2 Redis test — bao gồm TTL 30s expiry, LRU eviction, Redis fallback) |

📄 **Báo cáo kỹ thuật và số liệu thực nghiệm chi tiết:** [docs/EXPERIMENT_REPORT.md](docs/EXPERIMENT_REPORT.md)

---

## 6. Cấu trúc Dự án & Hướng dẫn Chạy

### Cấu trúc thư mục

```text
lambda-file-processing-api/
├── docs/
│   └── EXPERIMENT_REPORT.md       # Báo cáo thực nghiệm & chi tiết triển khai hệ thống
├── sql/
│   └── schema.sql                 # DDL 7 bảng PostgreSQL và các indexes
├── src/
│   ├── handlers/                  # 14 Lambda handlers (API, S3, SQS, SNS, Scheduler, DB init)
│   ├── lib/                       # Logic dùng chung (db, s3, sqs, sns, redis, excelProcessor, logger, response)
│   ├── layer/                     # Mã nguồn 3 shared modules cho Lambda Layer (pg-helper, logger, response-builder)
│   └── utils/                     # Tiện ích parse/generate Excel và multipart form-data
├── infra/
│   ├── 00–06, 99-*.sh             # Scripts triển khai & benchmark baseline đồng bộ/streaming
│   ├── 10–19-*.sh                 # Scripts S3, RDS PostgreSQL, VPC Endpoints & S3 Processor
│   ├── 20–29-*.sh                 # Scripts SQS, DLQ & Job Producer/Consumer
│   ├── 30–39-*.sh                 # Scripts SNS Topic, Filter Policies & Fan-out Consumers
│   ├── 40–49-*.sh                 # Scripts EventBridge Scheduler & Maintenance Lambda
│   └── 50–59-*.sh                 # Scripts Lambda Layer, L1 Container Cache & ElastiCache Redis
└── scripts/                       # Scripts build TypeScript, đóng gói zip/layer và bộ test cục bộ
```

### Kiểm tra và Đóng gói Cục bộ

```bash
# Cài đặt dependencies
npm install

# Kiểm tra TypeScript và biên dịch kèm Lambda Layer
npm run build:check
npm run build:layer

# Tạo các file Excel mẫu phục vụ test
npm run gen:test-files

# Chạy toàn bộ các bộ test cục bộ (sử dụng simulator / in-memory mocks)
npm run test:local
npm run test:phase2
npm run test:phase3
npm run test:phase4
npm run test:phase5
npm run test:phase6

# Đóng gói toàn bộ Lambda zips và Common Layer (tối ưu chạy trong WSL/Linux)
USE_LAYER=true npm run package
```

### Triển khai và Dọn dẹp trên AWS

Các script trong `infra/` được đánh số theo thứ tự phụ thuộc hạ tầng (yêu cầu AWS CLI đã cấu hình quyền phù hợp):

- **Triển khai từng tầng:** Chạy tuần tự `01-iam.sh` → `04-function-url.sh` (baseline API), tiếp theo `10–12` (S3 + RDS + VPC), `20–21` (SQS), `30–31` (SNS), `40` (Scheduler), `50` (Layer) và `52` (ElastiCache Redis).
- **Kiểm thử trên AWS:** `05-test.sh`, `06-benchmark.sh`, `13-s3-test.sh`, `22-sqs-test.sh`, `32-sns-test.sh`, `41-scheduler-test.sh`, `51-cache-test.sh`, `53-redis-test.sh`.
- **Dọn dẹp tài nguyên (ngược thứ tự để tránh lỗi phụ thuộc):** `59-cleanup-phase6.sh` → `49-cleanup-phase5.sh` → `39-cleanup-phase4.sh` → `29-cleanup-phase3.sh` → `19-cleanup-phase2.sh` → `99-cleanup.sh`.
