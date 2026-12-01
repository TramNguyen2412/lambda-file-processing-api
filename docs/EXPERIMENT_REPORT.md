# Báo cáo Thực nghiệm & Triển khai Hệ thống: `lambda-file-processing-api`

> **Dự án:** `lambda-file-processing-api` — AWS Serverless File Processing System  
> **Đối tượng xem xét:** Báo cáo kỹ thuật phục vụ review cùng Mentor (Mr. Thang)  
> **Runtime & Nền tảng:** Node.js 24 (`nodejs24.x`), TypeScript, AWS Lambda, API Gateway HTTP API, Lambda Function URLs, Amazon S3, RDS PostgreSQL, SQS (+ DLQ), SNS, EventBridge Scheduler, Lambda Layer, ElastiCache Redis  
> **Trạng thái tổng thể:** **Đã hoàn thành triển khai & kiểm thử end-to-end trên AWS (`ap-southeast-2`, Account `963348789774`)** · Toàn bộ 6 bộ kiểm thử cục bộ (`test:local`, `test:phase2`–`test:phase6`) và các kịch bản kiểm thử thực tế trên AWS đều đạt yêu cầu.

> **Quy ước đơn vị & ký hiệu số trong báo cáo:**  
> * **MB (Megabyte, hệ thập phân):** $1\text{ MB} = 1{,}000{,}000\text{ bytes}$.  
> * **MiB (Mebibyte, hệ nhị phân):** $1\text{ MiB} = 1{,}048{,}576\text{ bytes}$ (dùng cho cấp phát RAM, giới hạn byte thực tế như $6\text{ MiB} = 6{,}291{,}456\text{ bytes}$, $200\text{ MiB} = 209{,}715{,}200\text{ bytes}$). Lưu ý một số tài liệu hoặc thông báo của AWS sử dụng ký hiệu `MB` cho giá trị tính theo nhị phân; báo cáo sẽ ghi kèm số bytes thực tế để đối chiếu minh bạch.  
> * **Định dạng số:** Dấu phẩy `,` ngăn cách hàng nghìn (ví dụ: `10,485,760`), dấu chấm `.` cho phần thập phân (ví dụ: `19.234 s`) xuyên suốt toàn bộ báo cáo.

---

## 1. Tổng quan Hệ thống & Lộ trình Triển khai

### 1.1. Bài toán và Kiến trúc Hệ thống Hoàn chỉnh
`lambda-file-processing-api` là hệ thống xử lý file Excel (`.xlsx`) trên kiến trúc AWS Serverless. Hệ thống được phát triển qua 6 giai đoạn thực nghiệm nhằm trả lời từng bài toán kiến trúc cụ thể, và hiện đã hoàn thiện thành một pipeline thống nhất gồm các luồng phối hợp chặt chẽ:

1. **Khảo sát giới hạn đồng bộ & streaming (Baseline):** Đo lường ngưỡng payload thực tế (~4.50 MiB raw qua API Gateway/Lambda do Base64 inflation), tương quan CPU theo RAM (128 → 1,024 MB) và khả năng truyền dòng phản hồi tới 190 MiB qua Function URL `RESPONSE_STREAM`.
2. **Upload trực tiếp & Xử lý bất đồng bộ:** Client lấy S3 Presigned PUT URL (`POST /upload-to-s3`), upload thẳng file lên S3 (`input/`), kích hoạt `s3-processor` đọc và lưu dữ liệu có cấu trúc vào RDS PostgreSQL trong ACID transaction, đồng thời xuất file kết quả sang `processed/`.
3. **Truy vấn nhanh & Cache đa tầng:** `GET /file/{id}` đọc metadata qua **L1 Container Cache** → **L2 ElastiCache Redis** → **PostgreSQL** (tự fallback về DB khi Redis lỗi); `GET /file/{id}/rows` phân trang trực tiếp từ PostgreSQL.
4. **Xử lý lại job lỗi (Reprocessing):** `POST /process-job` đẩy các job `failed`/`timeout` vào hàng đợi SQS kèm DLQ để `job-consumer` thử lại có kiểm soát và cô lập lỗi không thể phục hồi.
5. **Phân phối sự kiện (Event Fan-out):** Transactional Outbox kết hợp SNS Topic + Filter Policy phân phối sự kiện `FILE_PROCESSED` và `FILE_FAILED` tới `audit-consumer` và `summary-consumer` độc lập.
6. **Bảo trì tự động & Tái sử dụng mã nguồn:** EventBridge Scheduler chạy định kỳ dọn `audit_logs`, timeout job treo và retry outbox; Lambda Layer chia sẻ thư viện `pg` và utilities dùng chung cho 8 VPC Lambdas.

### 1.2. Bảng Tổng hợp Lịch sử Triển khai & Phạm vi Xác minh

| Giai đoạn | Thành phần chính | Trạng thái trên AWS (`ap-southeast-2`) | Phạm vi kiểm chứng bổ sung (Local Suite) |
| :---: | :--- | :--- | :--- |
| **Phase 1** | API Gateway HTTP API, Lambda, Function URLs | **Deployed & Verified** (21/21 PASS + Benchmark A–D; bước đối chiếu Lambda Log ở TEST C `[INCONCLUSIVE]`) | `test:local` (4/4 PASS) |
| **Phase 2** | S3 Presigned URL, S3 Event, RDS PostgreSQL | **Deployed & Verified** (Schema 7 bảng + luồng chuẩn 1,000 rows PASS) | `test:phase2` (8/8 PASS — concurrent duplicate event, rollback, loop guard) |
| **Phase 3** | SQS (`jobs`), DLQ (`jobs-dlq`), VPC Endpoint | **Deployed & Verified** (`POST /process-job`, terminal error ack, `DLQ = 0`) | `test:phase3` (5/5 PASS — transient retry 3 lần vào DLQ, redrive, stale 180s) |
| **Phase 4** | Transactional Outbox, SNS Fan-out, Audit & Summary Consumers | **Deployed & Verified** (`notificationStatus = "published"` qua SNS VPC Endpoint) | `test:phase4` (5/5 PASS — filter policy `FILE_FAILED`, dedup, failure isolation) |
| **Phase 5** | EventBridge Scheduler (`daily`, `recovery`), `maintenance` Lambda | **Deployed & Verified** (2 Schedules `ENABLED`, manual invoke `mode=all` trên RDS thật) | `test:phase5` (4/4 PASS — xóa log > 30d, timeout job > 1h, fenced lease retry) |
| **Phase 6** | Lambda Layer (`common-layer:1`), L1 Container Cache, L2 ElastiCache Redis | **Deployed & Verified** (8 Lambdas gắn Layer; đo live DB `779 ms` → L2 `1–2 ms` → L1 `0–1 ms`) | `test:phase6` (6/6 PASS + L2 Redis test — TTL 30s expiry, LRU, fallback, Layer v1→v2) |

---

## 2. Phase 1 — API Gateway và AWS Lambda (`infra/01-iam.sh` → `infra/06-benchmark.sh`)

> **Trạng thái Phase 1:** **Deployed to AWS & Tested successfully** — 21/21 kịch bản kiểm thử đạt chuẩn (PASS) ở Giai đoạn 05 và hoàn thành 4 nhóm đo hiệu năng Giai đoạn 06 (TEST A, B, C, D; riêng TEST C bước đối chiếu trực tiếp Lambda CloudWatch Log Group ghi nhận `[INCONCLUSIVE]` do không truy xuất được trong cửa sổ polling).

### 2.1. Mở đầu & Mục đích thực nghiệm Phase 1

#### Mục đích thực nghiệm
Trong quá trình thiết kế các giải pháp điện toán không máy chủ (Serverless), việc tiếp nhận và xuất dữ liệu tệp tin nhị phân (đặc biệt là bảng tính Excel `.xlsx`) luôn phải đối mặt với các giới hạn nghiêmặt về kích thước tải trọng (payload quotas) và thời gian thực thi (execution timeout). Phase 1 được thiết lập nhằm:
* Xây dựng một môi trường Serverless chuẩn mực trên AWS phục vụ đo lường độc lập, hoàn toàn không sử dụng tầng lưu trữ trung gian S3, Database hay giao diện Frontend.
* Triển khai hệ thống gồm 5 hàm AWS Lambda chuyên biệt thực thi trên runtime Node.js 24 (`nodejs24.x`).
* Thiết lập 2 cổng giao tiếp độc lập: **Amazon API Gateway HTTP API** và **AWS Lambda Function URLs** (với 2 chế độ `BUFFERED` và `RESPONSE_STREAM`).
* Khảo sát thực nghiệm ranh giới tải lên (Upload Boundary) và cơ chế tải về (Response Streaming) đối với các file Excel có dung lượng từ nhỏ (vài chục KB) đến rất lớn (~23 MB).
* Phân tích và truy vết nguồn gốc từ chối của các mã lỗi `HTTP 413 Payload Too Large` thông qua hệ thống quan sát đa tầng (Observability: Access Logs, cURL Transport Traces, Lambda Handler Logs).

#### Trình tự và mối liên hệ giữa các giai đoạn Phase 1
Quá trình thực nghiệm Phase 1 được tự động hóa qua 6 giai đoạn có tính kế thừa chặt chẽ:
1. **`01-iam.sh` (Cấp quyền tối thiểu):** Khởi tạo IAM Execution Role bảo đảm Lambda chỉ có quyền ghi log vào CloudWatch, tuân thủ nguyên tắc Least Privilege.
2. **`02-lambda.sh` (Triển khai tính toán):** Đóng gói và phát hành 5 Lambda Functions với các mức cấp phát bộ nhớ (128 MB – 1,024 MB) và thời gian chạy phù hợp.
3. **`03-apigateway.sh` (Thiết lập cổng API):** Cấu hình API Gateway HTTP API v2, tích hợp proxy với Lambda, mở Stage `dev` và kích hoạt hệ thống ghi nhật ký truy cập (Stage Access Logging).
4. **`04-function-url.sh` (Thiết lập điểm cuối trực tiếp):** Kích hoạt Function URLs cho các hàm tạo file và tải file ở cả hai chế độ `BUFFERED` và `RESPONSE_STREAM`.
5. **`05-test.sh` (Kiểm thử tích hợp & Bóc tách ranh giới):** Thực thi 21 kịch bản kiểm thử từ cơ bản đến nâng cao để kiểm tra tính toàn vẹn dữ liệu và phân tích ranh giới từ chối của từng lớp hạ tầng.
6. **`06-benchmark.sh` (Đo lường hiệu năng & Khảo sát giới hạn phần cứng):** Thực hiện các phép đo định lượng về độ trễ giữa hai kênh upload, co giãn vCPU theo Memory, thực nghiệm timeout 5 giây, và truyền dòng phản hồi đến ngưỡng ~200 MiB.

---

### 2.2. Chi tiết từng giai đoạn triển khai (Giai đoạn 01 – 04)

### Giai đoạn 01: Thiết lập IAM Execution Role (`infra/01-iam.sh`)

#### a. Mục tiêu
Mọi hàm AWS Lambda khi khởi chạy đều yêu cầu một danh tính IAM (Execution Role) để ủy quyền cho dịch vụ Lambda thay mặt người dùng thực hiện các thao tác hệ thống cơ bản. Mục tiêu của giai đoạn này là cung cấp một IAM Role duy nhất, áp dụng chính sách cấp quyền tối thiểu tuyệt đối (Least Privilege), phục vụ cho tất cả các Lambda functions trong dự án.

#### b. Nội dung triển khai
* Thiết lập một **Trust Policy** (chính sách tin cậy) cho phép thực thể dịch vụ `lambda.amazonaws.com` thực hiện hành động `sts:AssumeRole`.
* Tạo IAM Role có tên quy ước theo dự án: `${PROJECT}-execution-role`.
* Gắn duy nhất chính sách do AWS quản lý: `AWSLambdaBasicExecutionRole` (`arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole`).
* Bổ sung cơ chế chờ (propagation delay) nhằm bảo đảm quyền IAM đã được đồng bộ toàn cầu trước khi bước sang giai đoạn triển khai hàm. Script được thiết kế bảo đảm tính **idempotent** (tự động bỏ qua nếu role đã tồn tại).

#### c. Thành phần được tạo và cấu hình
* **IAM Role:** `lambda-file-api-execution-role`.
* **Phạm vi quyền thực tế:** Role chỉ được phép tạo log groups, log streams và ghi sự kiện log vào CloudWatch (`logs:CreateLogGroup`, `logs:CreateLogStream`, `logs:PutLogEvents`). Tuyệt đối không cấp quyền truy cập S3, DynamoDB hay các dịch vụ không liên quan.

#### d. Kết quả thực hiện
Role được tạo thành công, xác nhận thông qua lệnh `aws iam get-role`. Danh tính này sẵn sàng để gắn vào các hàm Lambda ở Giai đoạn 02.

---

### Giai đoạn 02: Triển khai các Lambda Functions (`infra/02-lambda.sh`)

#### a. Mục tiêu
Triển khai mã nguồn ứng dụng (đã được biên dịch từ TypeScript sang JavaScript và đóng gói kèm dependencies production trong thư mục `zips/`) lên AWS Lambda trên runtime hiện đại Node.js 24.

#### b. Nội dung triển khai
Thay vì xây dựng một hàm đơn khối (Monolithic Function) đảm nhận mọi tác vụ, dự án phân tách thành 5 hàm chuyên biệt theo nguyên lý đơn trách nhiệm (Single Responsibility Principle):
1. **Tách biệt mức tiêu thụ tài nguyên:** Các tác vụ nhẹ (health check, info) chỉ cần 128 MB RAM, trong khi tác vụ nặng (tạo bảng tính 50,000 dòng) cần 1,024 MB RAM. AWS Lambda phân bổ tài nguyên CPU theo cấu hình bộ nhớ. Theo tài liệu AWS, hàm Lambda được cấp khoảng một vCPU tại mức 1,769 MB bộ nhớ; khi tăng bộ nhớ, năng lực CPU được phân bổ cũng tăng theo.
2. **Cô lập rủi ro bộ nhớ:** Nếu hàm phân tích Excel gặp tệp quá lớn dẫn đến áp lực bộ nhớ (heap pressure), sự cố chỉ nằm trong container của hàm đó mà không gây ảnh hưởng đến tính sẵn sàng của các API giám sát.
3. **Cấu hình Invoke Mode chuyên biệt:** Hàm streaming đòi hỏi cơ chế xử lý luồng phản hồi riêng biệt (`awslambda.streamifyResponse`), không thể gộp chung với các hàm đồng bộ thông thường.

#### c. Thành phần được tạo và cấu hình (Cấu hình khởi tạo từ `02-lambda.sh`)

| Tên Function | Handler | RAM | Timeout (Ban đầu) | Vai trò kiến trúc |
| :--- | :--- | :---: | :---: | :--- |
| `lambda-file-api-health` | `handlers/health.handler` | 128 MB | 10s | Kiểm tra nhịp tim, trả về runtime Node.js v24 và metadata bộ nhớ |
| `lambda-file-api-info` | `handlers/info.handler` | 128 MB | 10s | Cung cấp tài liệu tra cứu các giới hạn dịch vụ do AWS quy định |
| `lambda-file-api-upload-excel` | `handlers/uploadExcel.handler` | 512 MB | 60s | Tiếp nhận file (binary/multipart), kiểm tra Memory Guard (5 MiB), parse XLSX |
| `lambda-file-api-generate-excel` | `handlers/generateExcel.handler` | 1,024 MB | 120s | Khởi tạo bảng tính Excel trong RAM và trả về phản hồi đồng bộ (BUFFERED) |
| `lambda-file-api-generate-excel-stream` | `handlers/generateExcelStream.handler` | 1,024 MB | 120s\* | Khởi tạo bảng tính/dòng dữ liệu giả lập và truyền dòng (RESPONSE_STREAM) |

*\*Tất cả 5 hàm đều sử dụng chung `lambda-file-api-execution-role` và chạy trên runtime `nodejs24.x`. Riêng `lambda-file-api-generate-excel-stream` có timeout mặc định trong script triển khai `02-lambda.sh` là `120s`; tuy nhiên, cấu hình AWS thực tế tại thời điểm chạy benchmark Run 3 là `300s` (do một lần chạy trước đó bị ngắt giữa chừng). Script `06-benchmark.sh` đã ghi nhận đúng cấu hình `300s` trước khi chạy và khôi phục lại đúng giá trị này sau khi hoàn thành.*

#### d. Kết quả thực hiện
Cả 5 hàm đều được khởi tạo và chuyển sang trạng thái `State: Active`, sẵn sàng tiếp nhận các sự kiện kích hoạt từ API Gateway hoặc Function URLs.

---

### Giai đoạn 03: Thiết lập API Gateway HTTP API (`infra/03-apigateway.sh`)

#### a. Mục tiêu
Xây dựng một API Gateway làm cửa ngõ định tuyến công khai chính cho hệ thống. Dự án lựa chọn **HTTP API (API Gateway v2)** thay vì REST API cổ điển vì HTTP API có độ trễ thấp hơn, chi phí thấp hơn đáng kể, hỗ trợ mặc định chuẩn Payload Format 2.0 và trần tải trọng yêu cầu ở tầng tiếp nhận của API Gateway là **10 MB**.

#### b. Nội dung triển khai
* Khởi tạo HTTP API với cấu hình CORS toàn diện (`AllowOrigins='*'`, hỗ trợ `GET, POST, OPTIONS`).
* Thiết lập 4 Integrations theo kiểu `AWS_PROXY` (Payload Format 2.0) kết nối tới các hàm Lambda tương ứng.
* Khai báo 4 Routes:
  - `GET /health` → `lambda-file-api-health`
  - `GET /info` → `lambda-file-api-info`
  - `POST /upload-excel` → `lambda-file-api-upload-excel`
  - `GET /generate-excel` → `lambda-file-api-generate-excel`
* Cấp quyền `lambda:InvokeFunction` cho dịch vụ API Gateway (`apigw.amazonaws.com` / `apigateway.amazonaws.com`) trên từng hàm với Statement ID có tính idempotent.
* **Cấu hình Access Logging có cấu trúc:** Tạo CloudWatch Log Group `/aws/apigateway/lambda-file-api-access-logs` (lưu trữ 7 ngày) và kích hoạt ghi nhật ký JSON cho Stage `dev` (bật `auto-deploy`).

Định dạng nhật ký truy cập được chuẩn hóa như sau:
```json
{
  "requestId": "$context.requestId",
  "extendedRequestId": "$context.extendedRequestId",
  "requestTime": "$context.requestTime",
  "httpMethod": "$context.httpMethod",
  "routeKey": "$context.routeKey",
  "status": "$context.status",
  "responseLength": "$context.responseLength",
  "integrationStatus": "$context.integrationStatus",
  "integrationLatency": "$context.integrationLatency",
  "integrationErrorMessage": "$context.integrationErrorMessage",
  "integrationError": "$context.integration.error",
  "integrationRequestId": "$context.integration.requestId"
}
```

#### c. Thành phần được tạo và cấu hình
* **API Gateway HTTP API:** Tên `lambda-file-api-http-api`.
* **Stage:** `dev` với điểm cuối cơ sở (Base URL): `https://<api-id>.execute-api.<region>.amazonaws.com/dev`.
* **Log Group:** `/aws/apigateway/lambda-file-api-access-logs`.

#### d. Kết quả thực hiện
Các route được kích hoạt hoàn chỉnh. API Gateway đóng vai trò trung gian: khi client gửi request nhị phân, API Gateway sẽ tự động mã hóa Base64 phần body và đóng gói vào event JSON chuyển tiếp đến Lambda.

---

### Giai đoạn 04: Thiết lập Lambda Function URLs (`infra/04-function-url.sh`)

#### a. Mục tiêu
Lambda Function URL cung cấp một endpoint HTTPS chuyên dụng trực tiếp tới một hàm Lambda cụ thể mà không cần qua tầng trung gian API Gateway. Mục tiêu cấu hình Function URL trong dự án này là:
1. **Kiểm tra cơ chế Response Streaming (200 MB / 200 MiB):** API Gateway áp dụng trần cứng phản hồi 10 MB và giới hạn timeout 29 giây. Function URL với chế độ `RESPONSE_STREAM` cho phép truyền luồng phản hồi lớn theo tài liệu AWS (tối đa 200 MB) và kéo dài thời gian chạy tới 15 phút.
2. **Khảo sát đối chứng tải lên (Comparative Upload Baseline):** Tạo đường dẫn tải lên trực tiếp tới `upload-excel` để đối chiếu với API Gateway, xem xét liệu việc bỏ qua tầng kiểm soát 10 MB của API Gateway có làm thay đổi trần tải lên hay không.

#### b. Nội dung triển khai
Cấu hình 3 Function URLs với quyền công khai (`AuthType NONE`) và cấp quyền `lambda:InvokeFunctionUrl`:
1. `lambda-file-api-generate-excel`: Chế độ `BUFFERED` (dùng để đối chứng với API Gateway trên cùng tải trọng sinh Excel).
2. `lambda-file-api-generate-excel-stream`: Chế độ `RESPONSE_STREAM` (phục vụ truyền dòng dữ liệu lớn).
3. `lambda-file-api-upload-excel`: Chế độ `BUFFERED` (phục vụ đối chứng ranh giới upload trực tiếp).

#### c. Thành phần được tạo và cấu hình

| Function Name | Invoke Mode | URL Output (Định dạng) | Mục đích thử nghiệm |
| :--- | :---: | :--- | :--- |
| `generate-excel` | `BUFFERED` | `https://<url-id>.lambda-url.<region>.on.aws/` | Đo lường phản hồi đồng bộ (trần 6 MiB) |
| `generate-excel-stream` | `RESPONSE_STREAM` | `https://<url-id>.lambda-url.<region>.on.aws/` | Truyền dòng tệp/synthetic chunk (giới hạn tài liệu 200 MB) |
| `upload-excel` | `BUFFERED` | `https://<url-id>.lambda-url.<region>.on.aws/` | Đối chứng upload file nhị phân trực tiếp |

#### d. Kết quả thực hiện & Lưu ý kỹ thuật quan trọng
* Cả 3 Function URLs hoạt động ổn định và sẵn sàng nhận diện yêu cầu qua giao thức HTTPS.
* **Lưu ý kỹ thuật:** Function URL sử dụng cấu trúc Payload Format 2.0. Khi tiếp nhận request nhị phân, Function URL **vẫn tiến hành Base64-encode request body** tương tự API Gateway. Ở chế độ `BUFFERED`, Function URL vẫn bị chi phối bởi giới hạn 6 MiB (`6,291,456 bytes`) của `RequestResponse` invocation. Do đó, Function URL **không tự động loại bỏ chi phí Base64** khi tải file lên.

---

### 2.3. Giai đoạn 05: Kiểm thử chức năng và Khảo sát Giới hạn Kiến trúc (`infra/05-test.sh`)

Giai đoạn kiểm thử bao gồm **21 kịch bản kiểm thử độc lập**, được chia thành 4 nhóm nghiệp vụ chính (5 kịch bản Nhóm 1 + 7 kịch bản Nhóm 2 + 4 kịch bản Nhóm 3 + 5 mốc kích thước Nhóm 4 = 21 kịch bản). Toàn bộ 21/21 kịch bản đều đạt trạng thái **PASS** (kết quả thực tế trả về khớp với kỳ vọng thiết kế kiến trúc).

---

### Nhóm 1: Kiểm tra chức năng cơ bản & Tính toàn vẹn dữ liệu

Nhóm kiểm thử này xác nhận các chức năng nền tảng và khả năng bóc tách tệp nhị phân trong phạm vi tải trọng an toàn:

* **CORE-1 (Health Check):** Gửi `GET /health` qua API Gateway. Nhận mã `HTTP 200`, `status: "ok"`, runtime Node.js `v24.22.3`, thời gian xử lý còn lại `9,947 ms` (ghi nhận tại Stage Access Log ngày 25/11: `integrationLatency: 398 ms`).
* **CORE-2 (Info & System Limits):** Gửi `GET /info`. Nhận mã `HTTP 200` kèm tài liệu mô tả các giới hạn phần cứng của AWS (`integrationLatency: 407 ms`).
* **CORE-3A (Upload Raw Binary – 100 dòng):** Tải file Excel nhỏ dạng nhị phân thô (`10,696 bytes`, `Content-Type: application/octet-stream`). Nhận mã `HTTP 200`, phân tích chính xác 100 dòng dữ liệu, 5 cột.
* **CORE-3B (Upload Multipart Form-Data – 100 dòng):** Tải file qua định dạng biểu mẫu `multipart/form-data`. Nhận mã `HTTP 200`, bộ bóc tách `multipartParser` trích xuất thành công nội dung Excel và phân tích chuẩn xác 100 dòng.
* **CORE-4 (Upload Medium Excel – 1,000 dòng, `45,982 bytes`):** Tải file quy mô trung bình. Nhận mã `HTTP 200`, Lambda phân tích thành công 1,000 dòng (`parseElapsedMs: 550 ms` trong log baseline 05-test).

---

### Nhóm 2: Khảo sát Ranh giới Tải lên (Upload Boundary Testing)

Đây là phần trọng tâm của thực nghiệm, khảo sát hành vi của hệ thống khi kích thước file tăng dần qua các mốc ranh giới của API Gateway (10 MB) và Lambda (6 MiB = `6,291,456 bytes`).

#### Bảng tổng hợp kết quả thực nghiệm Upload Boundary

| Mã Test | Tệp kiểm thử | Kích thước thô | Đường dẫn | HTTP Status | Kết quả | Diễn giải tầng xử lý / từ chối |
| :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| **CORE-5.1** | `excel-1mb.xlsx` | `1,051,388 B` (`1.003 MiB` / `1.051 MB`) | API Gateway | **200 OK** | PASS | Vượt qua hạ tầng, Handler phân tích 10,581 dòng |
| **CORE-5.2** | `excel-3mb.xlsx` | `3,127,840 B` (`2.983 MiB` / `3.128 MB`) | API Gateway | **200 OK** | PASS | Vượt qua hạ tầng, Handler phân tích 31,743 dòng |
| **CORE-5.3** | `excel-5mb.xlsx` | `5,355,055 B` (`5.107 MiB` / `5.355 MB`) | API Gateway | **413 Too Large** | PASS | Bị từ chối trong quá trình API GW gọi Lambda (vượt 6 MiB) |
| **CORE-5.4** | `excel-12mb.xlsx` | `12,772,047 B` (`12.180 MiB` / `12.772 MB`) | API Gateway | **413 Too Large** | PASS | Bị từ chối tại API Gateway trước khi vào Stage Integration (>10 MB) |
| **CORE-5.5** | `Online Retail.xlsx` | `~23 MB` | API Gateway | **413 Too Large** | PASS | Bị từ chối tại API Gateway trước khi vào Stage Integration (>10 MB) |
| **CORE-5.6** | `invalid-corrupted.xlsx` | `107 bytes` | API Gateway | **422 Unprocessable** | PASS | Vượt qua hạ tầng, bị chặn bởi **Application Validation** |
| **CORE-5.7** | `excel-5mb.xlsx` | `5,355,055 B` (`5.107 MiB` / `5.355 MB`) | Function URL | **413 Too Large** | PASS | Bị từ chối tại giới hạn `RequestResponse` 6 MiB của Lambda |

---

#### Phân tích chuyên sâu: Hiện tượng Base64 Inflation và Ranh giới Upload thực tế

Một câu hỏi kiến trúc cốt lõi được đặt ra: **Tại sao một file Excel `5,355,055 bytes` (`5.107 MiB` / `5.355 MB`) hợp lệ, nhỏ hơn giới hạn 10 MB của API Gateway, vẫn bị từ chối với mã HTTP 413?**

Nguyên nhân xuất phát từ sự chuyển đổi giữa giao thức HTTP nhị phân và mô hình sự kiện JSON của AWS Lambda:
1. **Giới hạn gọi đồng bộ của Lambda:** AWS Lambda quy định giới hạn cứng cho tải trọng sự kiện gọi đồng bộ (`RequestResponse` invocation type) là **6 MiB (`6,291,456 bytes`)**. Giới hạn này áp dụng cho toàn bộ nội dung của JSON event chuyển vào hàm.
2. **Hiện tượng Base64 Inflation:** Khi client gửi một file nhị phân qua API Gateway v2, để truyền qua JSON, API Gateway mã hóa nội dung nhị phân thành chuỗi văn bản Base64 (`isBase64Encoded: true`). Thuật toán Base64 mã hóa mỗi nhóm 3 bytes thành 4 ký tự ASCII (có đệm `=` khi chiều dài không chia hết cho 3) theo công thức chính xác:
   $$\text{Base64 Bytes} = 4 \times \left\lceil \frac{\text{Raw Bytes}}{3} \right\rceil$$
   Làm dung lượng tăng thêm xấp xỉ **$\approx 33.3\%$**.
3. **Phép tính chính xác trên file `excel-5mb.xlsx` (`5,355,055 bytes`):**
   ```text
   Kích thước nhị phân thô:  5,355,055 bytes
   Kích thước sau Base64:    7,140,076 bytes   [= 4 × ceil(5,355,055 / 3)]
   Phần metadata còn lại:        1,014 bytes   (headers, requestContext, cookies...)
   -----------------------------------------
   Tổng payload sự kiện:     7,141,090 bytes
   ```
   Rõ ràng: $7,141,090\text{ bytes} > 6,291,456\text{ bytes}$ (vượt giới hạn 6 MiB tới `849,634 bytes`).
4. **Trần upload thực tế (Effective Raw Upload Ceiling):**
   Để toàn bộ JSON event không vượt quá `6,291,456 bytes`, kích thước tệp thô tối đa lý thuyết vào khoảng:
   $$\text{Max Raw File Size} \approx \frac{6,291,456 - 1,500}{4/3} \approx 4,717,467\text{ bytes} \quad (\approx \mathbf{4.50\text{ MiB}} \approx 4.72\text{ MB})$$
   Do đó, file `1.003 MiB` (CORE-5.1) và `2.983 MiB` (CORE-5.2) tải lên thành công, trong khi file `5.107 MiB` (CORE-5.3) chắc chắn thất bại.

---

#### Bóc tách nguồn gốc từ chối bằng CloudWatch Access Logs & cURL Telemetry

Đứng từ phía client, cả CORE-5.3 (`5.107 MiB`) và CORE-5.4 (`12.180 MiB`) đều trả về cùng mã lỗi `HTTP 413` và cùng chuỗi JSON generic: `{"message":"Request Entity Too Large"}`. Bằng cách kết hợp **CloudWatch Stage Access Logs** và **dấu vết truyền tải của cURL**, dự án đã phân tách được vị trí từ chối của hai phản hồi này:

```text
[Bản đồ Truy vết Nguồn gốc Từ chối]

Client (5.107 MiB Raw)  ──► [API GW Request Ingestion] ──(Pass)──► [Stage dev] ──(Base64 = 7.14 MB)──► [Lambda Invoke] ──(REJECT > 6 MiB)
                                                                                                             │
                                                                Access Log ghi nhận: integrationStatus=413 ◄─┘

Client (12.180 MiB Raw) ──► [API GW Request Ingestion] ──(REJECT Early: > 10 MB)
                                │
                                └── Không vào Stage dev, ngắt gửi sớm, trả HTTP 413 kèm apigw-requestid
```

##### 1. Trường hợp File `excel-5mb.xlsx` (`5,355,055 bytes`) qua API Gateway (`CORE-5.3`):
Dòng Access Log thực tế được trích xuất từ CloudWatch tại thời điểm kiểm thử:
```json
{
  "requestTime": "25/Nov/2026:02:48:38 +0000",
  "httpMethod": "POST",
  "routeKey": "POST /upload-excel",
  "status": "413",
  "responseLength": "38",
  "integrationStatus": "413",
  "integrationLatency": "42",
  "integrationErrorMessage": "-",
  "integrationRequestId": "-"
}
```
* **Phân tích bằng chứng:** `integrationLatency: "42"` cho thấy request đã đi qua Stage để gọi tích hợp Lambda trong 42 ms, và `integrationStatus: "413"` kèm `integrationRequestId: "-"` (container không được khởi tạo) xuất hiện trong bản ghi integration. **Đây là bằng chứng mạnh cho thấy lỗi 413 phát sinh trong quá trình API Gateway gọi Lambda, thay vì do logic kiểm tra file trong handler.**
* **Củng cố bởi đối chứng Function URL (`CORE-5.7`):** Khi gửi cùng file này trực tiếp qua Function URL (không qua API Gateway), kết quả trả về thông điệp trực tiếp từ dịch vụ Lambda:
  ```json
  {"Message":"7141090 byte payload is too large for the RequestResponse invocation type (limit 6291456 bytes)"}
  ```
  Con số `7,141,090 bytes` khớp chính xác với phép tính Base64 ở trên (`7,140,076 + 1,014`), củng cố chắc chắn kết luận lỗi 413 ở mốc 5.107 MiB xuất phát từ giới hạn `RequestResponse` 6 MiB của Lambda.

##### 2. Trường hợp File `excel-12mb.xlsx` (`12,772,047 bytes`) qua API Gateway (`CORE-5.4`):
Khi kiểm tra CloudWatch Access Logs của Stage `dev`, request này **không xuất hiện trong danh sách log**. Dấu vết cURL chi tiết (`curl -v`) ghi nhận:
```text
> POST /dev/upload-excel HTTP/2
> Host: re09mfu3ui.execute-api.ap-southeast-2.amazonaws.com
> Content-Type: application/octet-stream
> Content-Length: 12772047
> 
* TLSv1.3 (IN), TLS handshake, Newsession Ticket (4):
< HTTP/2 413 
< date: Wed, 25 Nov 2026 03:15:02 GMT
< content-length: 38
< apigw-requestid: HYHcljUQSwMEJQQ=
* HTTP error before end of send, stop sending
```
* **Phân tích bằng chứng:** Header `< apigw-requestid: HYHcljUQSwMEJQQ=` là định danh trả về từ API Gateway. Dòng `* HTTP error before end of send, stop sending` cho thấy API Gateway trả `HTTP 413` trước khi client kịp truyền xong body. Kết hợp với việc `Content-Length` (`12,772,047 bytes` $\approx 12.18\text{ MiB} / 12.77\text{ MB}$) vượt ngưỡng 10 MB và không có bản ghi trong Stage Access Logs:
  **Các dấu vết cURL và CloudWatch cho thấy request nhiều khả năng bị từ chối tại tầng tiếp nhận request của API Gateway, trước khi đi vào giai đoạn Stage Integration. Thực nghiệm xác nhận request không được chuyển tiếp thành công tới Lambda, nhưng không đủ bằng chứng từ phía client để xác định chính xác thành phần nội bộ nào của API Gateway thực hiện việc từ chối.**

##### 3. Trường hợp File không hợp lệ (`CORE-5.6`):
```json
{
  "status": "422",
  "integrationStatus": "200",
  "integrationLatency": "32",
  "integrationRequestId": "6c03b253-45e1-4581-8fde-351b9499f4c6"
}
```
* **Bằng chứng:** `integrationStatus: "200"` và `integrationRequestId` có UUID thực tế xác nhận request đã kích hoạt thành công container Lambda. Mã `status: "422"` do logic TypeScript trong handler kiểm tra không thấy chữ ký ZIP/PK nên trả về `HTTP 422 Unprocessable Entity`.

---

### Nhóm 3: Kiểm tra chức năng Sinh file Excel (Generate Excel)

Nhóm thử nghiệm này kiểm tra khả năng tạo bảng tính Excel trong bộ nhớ và truyền về client qua các phương thức khác nhau:

* **CORE-6 (Generate 1,000 dòng qua API Gateway):** Trả về file Excel hợp lệ dung lượng `57,498 bytes` (~56.15 KiB / 57.50 KB).
* **CORE-7 (Generate 50,000 dòng qua API Gateway):** Trả về file Excel hợp lệ dung lượng `2,585,492 bytes` (`~2.466 MiB` / `~2.585 MB`) với 50,000 dòng dữ liệu thực tế.
* **EXP-1 (Generate 50,000 dòng qua Function URL BUFFERED):** Trả về file Excel hợp lệ dung lượng `2,584,524 bytes` (`~2.465 MiB` / `~2.585 MB`).
* **EXP-2A (Generate 50,000 dòng qua Function URL RESPONSE_STREAM):** Trả về file Excel hợp lệ dung lượng `2,584,436 bytes` (`~2.465 MiB` / `~2.584 MB`).

**Nhận xét kỹ thuật:** Bảng tính Excel (.xlsx) là một gói nén ZIP (OpenXML). Dữ liệu văn bản và số của 50,000 dòng sau khi nén chỉ chiếm `~2.466 MiB` (`~2.585 MB`), nằm hoàn toàn dưới giới hạn 6 MiB của chế độ BUFFERED (và dưới giới hạn 10 MB của API Gateway), nên tải về thành công ở cả 3 phương thức.

---

### Nhóm 4: Kiểm tra Truyền dòng dữ liệu Phản hồi (Response Streaming – EXP-2B)

Thực nghiệm đo lường từ lần chạy hoàn tất 21/21 của `infra/05-test.sh` trên hàm `lambda-file-api-generate-excel-stream` ở chế độ **Synthetic Chunked Streaming** (chunk size = 64 KiB = `65,536 bytes`):

| Kích thước mục tiêu | Dung lượng thực nhận (Bytes) | Thời gian truyền | Thông lượng đo được\* | Trạng thái |
| :---: | :---: | :---: | :---: | :---: |
| **1 MiB** | `1,048,576` | **1,896 ms** (1.90 s) | 0.53 MiB/s | **PASS** |
| **5 MiB** | `5,242,880` | **4,180 ms** (4.18 s) | 1.20 MiB/s | **PASS** |
| **10 MiB** | `10,485,760` | **33,741 ms** (33.74 s) | 0.30 MiB/s | **PASS** |
| **25 MiB** | `26,214,400` | **14,091 ms** (14.09 s) | 1.77 MiB/s | **PASS** |
| **50 MiB** | `52,428,800` | **17,941 ms** (17.94 s) | 2.79 MiB/s | **PASS** |

*\*Ghi chú: Script `05-test.sh` tính toán thông lượng bằng phép chia nhị phân `(bytes / 1024 / 1024) / seconds` (tức MiB/s, trên console hiển thị nhãn `MB/s`). Thời gian `1,896 ms` đến `33,741 ms` được xác nhận trực tiếp từ log thực thi 21/21 của `infra/05-test.sh`.*

**Ý nghĩa kiến trúc:**
1. **Phá vỡ giới hạn đồng bộ:** Thử nghiệm thành công với các gói 10 MiB, 25 MiB và 50 MiB cho thấy Function URL `RESPONSE_STREAM` vượt qua trần 6 MiB (Lambda) và 10 MB (API Gateway) ở chiều tải về (response).
2. **Quy tắc điều tiết băng thông của AWS:** Theo tài liệu chính thức của AWS Lambda, 6 MB đầu tiên của response stream không bị giới hạn tốc độ; phần còn lại bị điều tiết băng thông ở mức 2 MBps (16 Mbps). Thông lượng đo thực tế ở các gói 25 MiB và 50 MiB (1.77 – 2.79 MiB/s) phù hợp với hành vi này.
3. **Phân định chiều xử lý:** **Response Streaming chỉ áp dụng cho chiều xuất dữ liệu từ Lambda về Client**, không mở rộng giới hạn tải lên (Upload Request Payload).

---

### 2.4. Giai đoạn 06: Đo lường Hiệu năng & Khảo sát Cấu hình Chuyên sâu (`infra/06-benchmark.sh`)

Giai đoạn 06 tập trung vào các phép đo định lượng về độ trễ, khả năng co giãn CPU theo Memory, xác minh lỗi timeout và khảo sát ngưỡng truyền dòng gần 200 MiB. Toàn bộ số liệu dưới đây được ghi nhận trực tiếp từ lần thực thi chuẩn hóa cuối cùng (Run 3), với cơ chế đối chiếu Request ID chính xác, tách biệt header/body và kiểm định toàn vẹn mẫu byte:

---

### 4.1. TEST A: So sánh Kênh Tải lên (API Gateway vs Function URL) với Tệp Nặng

Thực nghiệm sử dụng tệp `xxlarge-100000rows.xlsx` chứa **100,000 dòng dữ liệu thực tế** (5 cột), dung lượng thô **3,916,927 bytes (`~3.735 MiB` / `~3.917 MB`, ~5.22 MB ở dạng Base64 event)**. Thực hiện đo lặp lại 2 lần liên tiếp cho mỗi kênh:

| Lượt chạy (Run) | Kênh 1: API Gateway (`POST /upload-excel`) | Kênh 2: Lambda Function URL (`POST /`) | Chênh lệch thời gian Client |
| :---: | :---: | :---: | :---: |
| **Run 1** | **26.17 s** (Parse: **19.234 s** [`19,234 ms`], ReqID: `HYUjTjlhSwMEJQA=`) | **19.94 s** (Parse: **16.624 s** [`16,624 ms`], ReqID: `0050f988-...`) | Function URL nhanh hơn **6.23 s** |
| **Run 2** | **24.88 s** (Parse: **17.658 s** [`17,658 ms`], ReqID: `HYUnoj21ywMEKhg=`) | **19.56 s** (Parse: **16.433 s** [`16,433 ms`], ReqID: `f77f32e4-...`) | Function URL nhanh hơn **5.32 s** |
| **Trung bình (Mean)** | **25.53 s** (Parse TB: ~18.45 s) | **19.75 s** (Parse TB: ~16.53 s) | **Function URL nhanh hơn 5.78 s (+22.6%)** |

**Làm rõ phương pháp luận & Phân định kết quả:**
1. **Bản chất mã hóa Base64:** Cả API Gateway HTTP API v2 và Lambda Function URL đều sử dụng chuẩn Payload Format 2.0 và **đều nhận dữ liệu nhị phân dưới dạng Base64-encoded** (`isBase64Encoded: true`). Function URL **không loại bỏ chi phí Base64**.
2. **Phạm vi đo lường:** Script chỉ đo tổng thời gian ở phía client (`Total time`) và thời gian parse nội bộ Lambda (`parseElapsedMs`); không bóc tách riêng lẻ thời gian phân giải DNS, bắt tay TLS hay định tuyến nội bộ.
3. **Phân tích kết quả:** Trong hai lượt đo, Function URL có thời gian phản hồi phía client thấp hơn API Gateway trung bình 5.78 giây (22.6%). Kết quả cho thấy sự khác biệt về tổng thời gian phản hồi giữa hai phương thức truy cập trong điều kiện thực nghiệm này. Tuy nhiên, do số lượt đo còn hạn chế và chưa bóc tách latency từng tầng, chưa thể quy toàn bộ chênh lệch cho riêng overhead của API Gateway.

---

### 4.2. TEST B: Khảo sát Tương quan Memory & vCPU Scaling (128 MB vs 512 MB vs 1,024 MB)

Khối lượng công việc cố định: Sinh bảng tính Excel **10,000 dòng** (`GET /generate-excel?rows=10000`). Mọi dòng `REPORT` đều được đối chiếu 1-1 chính xác theo `Lambda Request ID` trích xuất từ header `X-Lambda-Request-Id`:

| Cấu hình RAM | Client Duration | Lambda Duration | Billed Duration | Max Memory Used | Init Duration | Request ID đối chiếu | Đánh giá |
| :---: | :---: | :---: | :---: | :---: | :---: | :--- | :--- |
| **128 MB** | **30.74 s** | **26,257.16 ms** | 27,020 ms | **127 MB** | 761.98 ms | `c3aac58f-2e7d-411c-...` | **PASS** (Dùng 127/128 MB) |
| **512 MB** | **7.42 s** | **5,446.15 ms** | 6,189 ms | **220 MB** | 742.27 ms | `fe1266ba-7936-490e-...` | **PASS** (Nhanh hơn **4.82×**) |
| **1,024 MB** | **6.44 s** | **2,616.03 ms** | 3,361 ms | **265 MB** | 744.53 ms | `81b185a8-5967-4880-...` | **PASS** (Nhanh hơn **10.04×**) |

#### Phân tích mức tiêu thụ tài nguyên tính toán (GB-seconds)
1. **vCPU co giãn theo RAM:** Khi nâng RAM từ 128 MB lên 512 MB, `Lambda Duration` giảm từ **26.26 s xuống 5.45 s** (nhanh gấp **4.82 lần**). Nâng tiếp lên 1,024 MB, thời gian xử lý giảm còn **2.62 s** (nhanh gấp **10.04 lần** so với 128 MB).
2. **Tiêu thụ bộ nhớ thực tế (`Max Memory Used`):** Ở mức 128 MB, tiến trình Node.js đạt **127 MB trên giới hạn 128 MB** (gần chạm ngưỡng bộ nhớ cấu hình). Ở mức 512 MB và 1,024 MB, mức sử dụng tối đa đo được là 220 MB và 265 MB.
3. **So sánh mức tiêu thụ tính toán (`Billed Duration × GB`):**
   * **128 MB ($0.125\text{ GB}$):** $27.020\text{ s} \times 0.125\text{ GB} = \mathbf{3.3775\text{ GB-seconds}}$
   * **512 MB ($0.500\text{ GB}$):** $6.189\text{ s} \times 0.500\text{ GB} = \mathbf{3.0945\text{ GB-seconds}}$
   * **1,024 MB ($1.000\text{ GB}$):** $3.361\text{ s} \times 1.000\text{ GB} = \mathbf{3.3610\text{ GB-seconds}}$

> **Lưu ý về phạm vi phép tính:** Phép tính trên chỉ xét mức tiêu thụ bộ nhớ nhân với thời gian tính phí của Lambda (GB-seconds), chưa bao gồm request charges và các chi phí dịch vụ liên quan (API Gateway, CloudWatch Logs...). Kết quả cho thấy cấu hình **512 MB** có mức tiêu thụ GB-seconds thấp nhất (`3.0945 GB-seconds`) trong ba cấu hình được thử nghiệm, trong khi cấu hình **1,024 MB** đạt tốc độ xử lý nhanh gấp **10.04 lần** mức 128 MB với mức tiêu thụ GB-seconds gần tương đương (`3.3610` so với `3.3775`).

---

### 4.3. TEST C: Xác nhận Lambda Timeout qua API Gateway Access Logs và đối chiếu CloudWatch

* **Cấu hình:** Hạ timeout của `generate-excel` xuống **5 giây**; gửi request với tham số `?rows=100&delay=10`.
* **Dữ liệu thu thập theo từng tầng:**
  - **Tầng Client:** Nhận `HTTP 500 Internal Server Error` sau **6.270 giây** (`API GW Request ID: HYU-Oh5iywMEPKA=`).
  - **Tầng API Gateway Access Logs (`/aws/apigateway/lambda-file-api-access-logs`):** Đã trích xuất thành công bản ghi của `HYU-Oh5iywMEPKA=`:
    * `API GW Integration Request ID`: `1e887eb0-fb94-4d53-8573-3f01cad379e3`
    * `API GW Integration Status`: `200`
    * `Integration Error`: `"The Lambda function returned the following error: RequestId: 1e887eb0-fb94-4d53-8573-3f01cad379e3 Error: Task timed out after 5.00 seconds. Check your Lambda function code and try again."`
  - **Tầng Lambda CloudWatch Logs (`/aws/lambda/lambda-file-api-generate-excel`):** Bản ghi tương ứng chưa được truy xuất thành công trong cửa sổ polling của Step C2.
* **Kết luận phân định rõ ràng:**
  Thực nghiệm **xác nhận Lambda bị timeout sau 5 giây** thông qua thông điệp Integration Error trong API Gateway Access Log (`RequestId: 1e887eb0-fb94-4d53-8573-3f01cad379e3 Error: Task timed out after 5.00 seconds`). Tuy nhiên, bản ghi Lambda CloudWatch Logs tương ứng chưa được truy xuất thành công trong thời gian chạy script, do đó **chưa hoàn tất đối chiếu trực tiếp giữa hai log group** (script ghi nhận trạng thái `[INCONCLUSIVE]` cho bước đối chiếu Log Group Lambda).

---

### 4.4. TEST D: Khảo sát True Response Streaming & Ngưỡng Giới hạn Phản hồi ~200 MiB

Tất cả các gói kiểm thử đều tách riêng hoàn toàn HTTP Headers (`-D`) và Response Body (`-o`), kèm thuật toán Python đối chiếu từng byte với cấu trúc `chunkBuffer` 64 KiB của generator:

| Gói dữ liệu mục tiêu | Header Bytes (Tách riêng) | Body Bytes thực nhận | Body (MiB) | TTFB | Tổng thời gian | Thông lượng\* | Kiểm tra thành phần (`HTTP` / `cURL` / `Size` / `Content`) | Trạng thái |
| :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| **10 MiB** (`10,485,760 B`) | 508 B | **10,485,760 B** | 10.0000 | 1.54 s | 4.59 s | 2.18 MiB/s | YES / YES / YES / YES | **PASS - COMPLETE** |
| **50 MiB** (`52,428,800 B`) | 508 B | **52,428,800 B** | 50.0000 | 0.45 s | 7.69 s | 6.50 MiB/s | YES / YES / YES / YES | **PASS - COMPLETE** |
| **100 MiB** (`104,857,600 B`) | 510 B | **104,857,600 B** | 100.0000 | 0.45 s | 21.88 s | 4.57 MiB/s | YES / YES / YES / YES | **PASS - COMPLETE** |
| **190 MiB** (`199,229,440 B`) | 510 B | **199,229,440 B** | 190.0000 | 0.45 s | 63.58 s | 2.99 MiB/s | YES / YES / YES / YES | **PASS - COMPLETE** |
| **205 MiB** (`214,958,080 B`) | 510 B | **209,714,917 B** | 199.9997 | 0.56 s | 79.99 s | 2.50 MiB/s | YES / YES / NO / YES | **PASS - QUOTA LIMIT OBSERVED** |

*\*Thông lượng hiển thị theo giá trị `MiB/s` (tính từ `(Body_Bytes / 1,048,576) / Total_Time`, trên console script hiển thị nhãn `MB/s`).*

#### Phân tích Chuyên sâu Mốc 10–205 MiB:
1. **Xác nhận toàn vẹn 4 mốc 10–190 MiB:** Cả 4 gói đều đạt **4/4 tiêu chí kiểm định** (`HTTP 200`, `cURL exit 0`, khớp 100% số bytes mục tiêu, và khớp 100% chuỗi byte đầu/đuôi của bộ sinh 64 KiB). Vì bản ghi 68 bytes không chia hết 65,536 bytes ($65,536 \pmod{68} = 52$), phần đuôi của mọi gói chuẩn kết thúc tại ký tự thứ 52 (`...,Benchmark,100,9`), hoàn toàn phù hợp với thiết kế của generator.
2. **Quan sát tại mốc 205 MiB:**
   * Dung lượng mục tiêu yêu cầu: **214,958,080 bytes** (`205.0000 MiB`).
   * Dung lượng body thực nhận (tách riêng với 510 bytes header): **209,714,917 bytes** (`199.9997 MiB`), thấp hơn mốc `200 MiB` (`209,715,200 bytes`) là **283 bytes**.
   * Phần đuôi tệp khớp chính xác mẫu byte generator cho tới điểm cắt giữa dòng (`...99.00,OK\n1,2024-01-01,Synthetic_Stream_Record,Benc`).
   * **Kết luận thận trọng:** Kết quả cho thấy luồng phản hồi bị cắt tại khoảng 200 MiB, phù hợp với giới hạn phản hồi 200 MB được AWS công bố. Tuy nhiên, thực nghiệm **chưa xác định được chính xác nguyên nhân của độ lệch 283 bytes** so với mốc 200 MiB danh nghĩa (và không quy kết 283 bytes này cho HTTP headers, vốn đã được tách riêng là 510 bytes).

---

### 2.5. Tổng kết Kết quả Thực nghiệm Phase 1

Qua 6 giai đoạn thực hiện từ dựng hạ tầng đến đo hiệu năng, mini-project ghi nhận các kết quả thực tế sau:

1. **Hạ tầng tự động hóa hoàn chỉnh & An toàn:** Toàn bộ vòng đời từ IAM Role, 5 Lambda Functions, API Gateway HTTP API v2 đến Function URLs (BUFFERED & RESPONSE_STREAM) được tự động hóa hoàn toàn kèm cơ chế `trap cleanup` khôi phục cấu hình gốc.
2. **Độ tin cậy của bộ kiểm thử:** 
   * Giai đoạn 05: Đạt **21/21 tests PASS** về ranh giới tải lên và tính toàn vẹn dữ liệu.
   * Giai đoạn 06: Hoàn tất 4 nhóm benchmark với đối chiếu Request ID chính xác và số liệu thực nghiệm minh bạch.
3. **Ranh giới tải lên (Upload Boundary):**
   * Tải file nhị phân đồng bộ qua API Gateway/Lambda bị khống chế ở trần hiệu dụng **~4.50 MiB raw** (`~4.72 MB`) do chi phí Base64 inflation (+33.3%, làm payload vượt trần 6 MiB = `6,291,456 bytes`).
   * Kênh Function URL rút ngắn trung bình **22.6%** thời gian client chờ đợi (`19.75 s` vs `25.53 s`) so với API Gateway trên cùng tệp 100,000 dòng (`3,916,927 bytes` = `3.735 MiB` / `3.917 MB`), dù cả hai kênh đều dùng Base64 encoding.
4. **Quy luật cấp phát tài nguyên (vCPU, Memory & GB-seconds):**
   * Tăng RAM từ 128 MB lên 1,024 MB giúp rút ngắn thời gian thực thi Lambda tới **10.04 lần** (`26.26 s` xuống `2.62 s`).
   * Xét riêng tài nguyên tính toán theo `GB-seconds` (chưa gồm request charges và phí dịch vụ khác), cấu hình **512 MB** có mức tiêu thụ thấp nhất (`3.0945 GB-s`), trong khi **1,024 MB** (`3.3610 GB-s`) đạt tốc độ cao nhất với mức tiêu thụ GB-seconds gần tương đương mức 128 MB (`3.3775 GB-s`).
5. **Giải pháp Response Streaming cho dữ liệu lớn:**
   * Cơ chế `RESPONSE_STREAM` vượt qua trần 6 MiB (Lambda) và 10 MB (API Gateway), truyền tải hoàn chỉnh tới **190 MiB** (`199,229,440 bytes`) với TTFB $< 0.6\text{ s}$.
   * Tại mốc 205 MiB, luồng dữ liệu bị cắt tại **209,714,917 bytes** (`199.9997 MiB`, lệch 283 bytes dưới mốc 200 MiB), phù hợp với giới hạn phản hồi 200 MB được AWS công bố (dù nguyên nhân độ lệch 283 bytes chưa được xác định cụ thể).

---

### 2.6. Phạm vi Hoàn thành Phase 1

* [x] **Giai đoạn 01 (`01-iam.sh`):** Khởi tạo Execution Role và kiểm soát quyền CloudWatch Logs tối thiểu.
* [x] **Giai đoạn 02 (`02-lambda.sh`):** Đóng gói và triển khai 5 Lambda Functions trên Node.js 24.
* [x] **Giai đoạn 03 (`03-apigateway.sh`):** Thiết lập HTTP API, ánh xạ routes và cấu hình Structured JSON Access Logging.
* [x] **Giai đoạn 04 (`04-function-url.sh`):** Thiết lập Function URLs chế độ BUFFERED và RESPONSE_STREAM.
* [x] **Giai đoạn 05 (`05-test.sh`):** Thực thi 21 kịch bản kiểm thử biên, phân tích Access Logs và xác nhận ranh giới hạ tầng.
* [x] **Giai đoạn 06 (`06-benchmark.sh`):** Hoàn tất chuẩn hóa đo lường hiệu năng Upload (100k rows), Memory Scaling (128/512/1,024 MB kèm CloudWatch REPORT), **Timeout Verification (API Gateway Access Log; Lambda CloudWatch Log chưa đối chiếu trực tiếp)**, và Response Streaming (10–205 MiB).

---

## 3. Luồng Upload S3 & Lưu trữ PostgreSQL (Phase 2)

> **Trạng thái:** **Deployed to AWS & Verified (Normal flow verified on AWS; Local test suite 8/8 PASS)** · Các kịch bản biên như concurrent duplicate S3 invoke và đối chiếu CloudWatch `Invocations = 0` trên `processed/loop-test/` được kiểm chứng qua local simulator, chưa kích hoạt/đối chiếu trực tiếp trên AWS.

### 3.1. Mục đích và Vấn đề Giải quyết
Thực nghiệm ở Phase 1 cho thấy việc gửi file nhị phân trực tiếp qua API Gateway / Lambda `BUFFERED` bị giới hạn ở **~4.50 MiB raw** do Base64 inflation (+33.3%) làm payload vượt trần 6 MiB của Lambda. Đồng thời, kiến trúc không có nơi lưu trữ bền vững cho file gốc, file kết quả và dữ liệu đã bóc tách.

Thành phần này giải quyết bài toán trên bằng cách tách luồng truyền file nặng ra khỏi API Gateway: client upload trực tiếp file Excel lên **Amazon S3**, hệ thống tự động kích hoạt xử lý bất đồng bộ, lưu toàn bộ các dòng dữ liệu vào **Amazon RDS for PostgreSQL** theo chuẩn ACID và cung cấp API để client tra cứu trạng thái lẫn dữ liệu phân trang.

### 3.2. Luồng Hoạt động
```mermaid
sequenceDiagram
    participant C as Client
    participant API as API Gateway / upload-to-s3
    participant S3 as Amazon S3
    participant Proc as Lambda: s3-processor
    participant DB as RDS PostgreSQL

    C->>API: POST /upload-to-s3
    API->>DB: Tạo job (status = pending)
    API-->>C: Trả về fileId + Presigned PUT URL (300s)
    C->>S3: PUT file trực tiếp vào input/{fileId}/original.xlsx
    S3->>Proc: Event ObjectCreated (prefix input/, suffix .xlsx)
    Proc->>DB: Atomic claim (pending -> processing)
    Proc->>S3: Tải file gốc & parse Excel
    Proc->>DB: Transaction: INSERT file_records + UPDATE uploading
    Proc->>S3: Upload file kết quả lên processed/{fileId}/result.xlsx
    Proc->>DB: UPDATE status = processed
```

1. **Xin quyền upload:** Khi client muốn xử lý một file Excel, client gọi API khởi tạo job. Hệ thống tạo một bản ghi theo dõi trong cơ sở dữ liệu với trạng thái chờ (`pending`) và cấp một đường dẫn upload tạm thời (Presigned URL) trỏ thẳng vào thư mục đầu vào trên S3.
2. **Upload trực tiếp & kích hoạt xử lý:** Client đẩy file thẳng lên S3 qua đường dẫn đó mà không đi qua API Gateway hay Lambda. Ngay khi file xuất hiện trong thư mục đầu vào (`input/`), S3 tự động phát sự kiện kích hoạt một hàm xử lý nền.
3. **Xử lý & lưu trữ nhất quán:** Hàm xử lý nền chiếm quyền xử lý duy nhất cho job, đọc file từ S3, phân tích toàn bộ các dòng Excel và ghi hàng loạt vào bảng dữ liệu trong một transaction duy nhất. Sau khi tạo file kết quả ở thư mục đầu ra (`processed/`), trạng thái job được đánh dấu hoàn tất (`processed`).
4. **Tra cứu kết quả:** Client dùng `fileId` để kiểm tra tiến độ xử lý hoặc lấy dữ liệu các dòng theo từng trang.

### 3.3. Chi tiết Triển khai Kỹ thuật
* **Entry points & Handlers:**
  * `POST /upload-to-s3` (`src/handlers/uploadToS3.ts`, 128 MB, 30s, VPC): Tạo bản ghi `file_jobs` (`status='pending'`) và sinh S3 Presigned PUT URL (`input/{fileId}/original.xlsx`, TTL 300s).
  * `lambda-file-api-s3-processor` (`src/handlers/s3Processor.ts` + `src/lib/excelProcessor.ts`, 512 MB, 120s, VPC): Nhận sự kiện `s3:ObjectCreated:*` (filter `prefix: input/`, `suffix: .xlsx`).
  * `GET /file/{id}` & `GET /file/{id}/rows` (`src/handlers/fileQuery.ts`, 256 MB, 30s, VPC): Truy vấn trạng thái job và dữ liệu phân trang (`limit`/`offset`).
* **Database Schema (`sql/schema.sql`):** Khởi tạo 7 bảng (`file_jobs`, `file_records`, `processing_jobs`, `outbox`, `audit_logs`, `daily_summaries`, `consumer_processed_events`) kèm các partial/lookup indexes.
* **Cơ chế Idempotency, Transaction và Chống vòng lặp:**
  1. **Atomic Claim:** Lệnh `UPDATE file_jobs SET status='processing', started_at=NOW() WHERE file_id=$1 AND status='pending' RETURNING file_id` đảm bảo khi S3 gửi trùng event đồng thời, chỉ 1 invocation claim thành công; invocation còn lại nhận `0 rows` và thoát sớm.
  2. **PostgreSQL Transaction (`src/lib/db.ts` – `withTransaction`):** Mượn cố định một `PoolClient` (`pool.connect()`), thực thi `BEGIN` → batch `INSERT INTO file_records ... ON CONFLICT (file_id, row_index) DO NOTHING` → `UPDATE file_jobs SET status='uploading'` → `COMMIT` (hoặc `ROLLBACK` khi lỗi) và `client.release()` trong `finally`.
  3. **Phân loại lỗi:** Lỗi terminal (`NoSuchKey`, file thiếu chữ ký ZIP/PK hoặc malformed) chuyển `status='failed'` và return cleanly (tránh retry vô ích); lỗi transient reset `status='pending'` và throw để Lambda async retry.
  4. **Chống vòng lặp vô hạn:** S3 Event Notification chỉ kích hoạt trên `prefix: input/`, `suffix: .xlsx`; handler đồng thời kiểm tra lại prefix/suffix ở code trước khi xử lý (`processed/` bị bỏ qua).

### 3.4. Kết quả Triển khai và Kiểm thử Thực tế

#### Kiểm thử Cục bộ (`npm run test:phase2` — 8/8 PASS)
Kiểm thử trên mã biên dịch `dist/` kết hợp in-memory transactional PostgreSQL & S3 simulator:

| Kịch bản kiểm thử | Kết quả | Chi tiết xác minh |
| :--- | :---: | :--- |
| **1. Normal flow (`POST /upload-to-s3` → S3 Event)** | **PASS** | Job chuyển `pending → processing → uploading → processed`; 50 rows lưu DB; `processed/{fileId}/result.xlsx` hợp lệ |
| **2. Option B (Direct S3 upload không qua API)** | **PASS** | `INSERT ... ON CONFLICT DO NOTHING` tự tạo `file_jobs` và xử lý thành công 50 rows |
| **3. Concurrent duplicate S3 events (`Promise.all`)** | **PASS** | Chỉ 1/2 invocation claim được job; `file_records` có đúng 50 rows (không bị nhân đôi) |
| **4. Transaction rollback khi lỗi DB giữa chừng** | **PASS** | `ROLLBACK` giữ `0` orphaned records trong `file_records`; job reset về `pending` |
| **5. Terminal errors (Corrupted XLSX & `NoSuchKey`)** | **PASS** | `file_jobs.status = 'failed'`, ghi `error_message`, return cleanly |
| **6. Infinite loop guard (`processed/` & `.txt`)** | **PASS** | Bỏ qua hoàn toàn, không tạo job hay xử lý |
| **7. Query API (`GET /file/:id`, `/rows`, `404`, `400`)** | **PASS** | Trả đúng metadata, phân trang `limit=10&offset=5`, `404` khi không tồn tại, `400` khi UUID sai |

#### Triển khai & Kiểm thử trên AWS (`ap-southeast-2`, Account `963348789774`)
* **Hạ tầng đã triển khai (`infra/10-s3-rds.sh`, `11-db-schema.sh`, `12-s3-processor.sh`):**
  * **S3 Bucket:** `lambda-file-api-data-963348789774` (Event Notification `s3:ObjectCreated:*`, filter `prefix: input/`, `suffix: .xlsx`).
  * **VPC & Networking:** `vpc-00c2860082f941555`, `SG_LAMBDA=sg-066d3bf704547d093`, `SG_RDS=sg-0d0fa4a581252ed88`, S3 Gateway Endpoint, Secrets Manager Interface Endpoint (`subnet-0310fa3048f370809`).
  * **RDS PostgreSQL & Secrets Manager:** `lambda-file-api-db` (`db.t3.micro`, private, 3-AZ DB Subnet Group `lambda-file-api-db-subnet-group`), secret `lambda-file-api/db-credentials`. Schema `sql/schema.sql` (7 bảng) được áp dụng thành công qua one-shot VPC Lambda `lambda-file-api-db-init` (`{"ok":true,"sqlLength":4154}`).
  * **Lambda & API GW:** `upload-to-s3`, `s3-processor`, `file-query` gắn vào API `re09mfu3ui`.
* **Kết quả kiểm thử trên AWS (`infra/13-s3-test.sh`):**
  * **Normal Flow (`medium-1000rows.xlsx`):** `POST /upload-to-s3` tạo `fileId = 52420ee1-e837-4bfb-983a-4381025dccda` → PUT qua presigned URL → sau 15s, `GET /file/{id}` trả `status: "processed"`, `rowCount: 1000`, `processedKey: "processed/52420ee1-e837-4bfb-983a-4381025dccda/result.xlsx"`; `GET /file/{id}/rows?limit=5&offset=0` trả `returnedCount: 5`, `total: 1000`.

### 3.5. Nhận xét Kỹ thuật và Giới hạn Phạm vi
* **Kiến trúc lưu trữ tách biệt:** S3 chịu trách nhiệm lưu file gốc (`input/`) và file đã xử lý (`processed/`); RDS PostgreSQL lưu metadata và dữ liệu từng dòng có cấu trúc.
* **Phạm vi chưa kiểm chứng trực tiếp trên AWS:** Kịch bản upload file `processed/loop-test/result.xlsx` đã chạy trên S3, nhưng bước đối chiếu CloudWatch metric `Invocations = 0` và bài test concurrent duplicate S3 invoke mới được xác minh ở local simulator (`test:phase2`).

---

## 4. Luồng Xử lý lại Job Lỗi với SQS & DLQ (Phase 3)

> **Trạng thái:** **Deployed to AWS & Verified (Producer/Consumer, SQS VPC Endpoint, terminal error ack & `DLQ = 0` verified on AWS; Local test suite 5/5 PASS)** · Kịch bản transient retry 3 lần đẩy vào DLQ và stale-claim recovery `180s` được kiểm chứng qua local test suite, chưa tạo lỗi transient nhân tạo trên AWS.

### 4.1. Mục đích và Vấn đề Giải quyết
S3 Event chỉ kích hoạt xử lý tự động đúng một lần khi file được upload lên S3. Nếu một file bị lỗi (`failed`) hoặc quá thời gian xử lý (`timeout`), hệ thống cần một cơ chế để client chủ động yêu cầu chạy lại mà không cần upload lại file, đồng thời tách bước tiếp nhận request khỏi bước xử lý nặng và cô lập các lỗi không thể tự phục hồi.

> **Lưu ý kiến trúc:** SQS được dùng cho **reprocessing theo yêu cầu** (`POST /process-job`), không thay thế luồng kích hoạt tự động của S3 Event. Cả hai luồng đều dùng chung logic xử lý Excel cốt lõi.

### 4.2. Luồng Hoạt động
```mermaid
flowchart LR
    C["Client"] -->|"POST /process-job"| Prod["Lambda: job-producer"]
    Prod -->|"1. Check failed/timeout -> pending"| DB[("RDS PostgreSQL")]
    Prod -->|"2. Enqueue job + trả 202"| SQS["SQS: lambda-file-api-jobs"]
    SQS -->|"BatchSize = 1"| Cons["Lambda: job-consumer"]
    Cons -->|"Đọc & ghi result"| S3["Amazon S3"]
    Cons -->|"Dùng chung processExcelFile"| DB
    SQS -->|"Lỗi transient >= 3 lần"| DLQ["SQS: jobs-dlq"]
```

1. **Tiếp nhận yêu cầu chạy lại:** Khi một file trước đó bị `failed` hoặc `timeout` cần xử lý lại, client gửi yêu cầu kèm `fileId`. Hệ thống kiểm tra xem file có đủ điều kiện chạy lại không; nếu hợp lệ, hệ thống chuyển trạng thái về `pending`, đưa một thông điệp job vào hàng đợi SQS và phản hồi `202 Accepted` ngay lập tức.
2. **Consumer xử lý bất đồng bộ:** Một Lambda consumer riêng biệt nhận từng message từ hàng đợi SQS, kiểm tra bảng theo dõi job để tránh xử lý trùng và tái sử dụng logic phân tích Excel chung để xử lý lại file từ S3.
3. **Kiểm soát retry & cô lập lỗi (DLQ):** Nếu lỗi là do file hỏng vĩnh viễn (không thể tự sửa khi chạy lại), consumer ghi nhận trạng thái lỗi và xác nhận hoàn tất message để không lãng phí tài nguyên retry. Nếu là lỗi tạm thời (mất kết nối DB/S3), consumer ném lỗi để SQS tự động thử lại tối đa 3 lần trước khi chuyển message sang Dead-Letter Queue (DLQ).

### 4.3. Chi tiết Triển khai Kỹ thuật
* **`POST /process-job` (`src/handlers/jobProducer.ts`, 128 MB, 30s, VPC):**
  * Chuyển đổi nguyên tử `file_jobs.status IN ('failed', 'timeout') → 'pending'` (trả `404` nếu không tồn tại, `409 Conflict` nếu đang ở `pending`/`processing`/`uploading`/`processed`).
  * Đẩy message JSON `{ jobId, fileId, s3Key, enqueuedAt, requestedBy }` vào SQS (`202 Accepted`). Nếu `sqs.send()` thất bại, thực hiện compensating rollback trạng thái về `'failed'` và trả `503`.
* **`lambda-file-api-job-consumer` (`src/handlers/jobConsumer.ts`, 512 MB, 150s, VPC):**
  * Gắn SQS Event Source Mapping với `BatchSize = 1`, `VisibilityTimeout = 900s` ($= 6\times$ Lambda timeout để tránh message hiện lại trong khi hàm đang chạy hoặc retry).
  * Sử dụng bảng `processing_jobs` (kèm cơ chế **stale recovery `180s`** cho các claim bị kẹt) để phân biệt duplicate message (`status='completed'` → acknowledge an toàn) với message lỗi cần retry (`status='failed'` → cho phép tăng `attempts`).
  * Claim `file_jobs` và gọi hàm dùng chung `processExcelFile({ mode: 'sqs', alreadyClaimed: true, throwOnTerminalError: true })` (`src/lib/excelProcessor.ts`).
* **DLQ & Phân loại lỗi:** `maxReceiveCount = 3` trên `lambda-file-api-jobs` trỏ về `lambda-file-api-jobs-dlq` (retention 7 ngày). Lỗi terminal (`NoSuchKey`, file sai định dạng) cập nhật `failed` và return cleanly; lỗi transient throw error để SQS tăng receive count và retry.

### 4.4. Kết quả Triển khai và Kiểm thử Thực tế

#### Kiểm thử Cục bộ (`npm run test:phase3` — 5/5 PASS)

| Kịch bản kiểm thử | Kết quả | Chi tiết xác minh |
| :--- | :---: | :--- |
| **1. Producer guards (`404`, `409`, `503` rollback)** | **PASS** | Từ chối `pending`/`processed` với `409`; revert về `'failed'` nếu `SendMessage` lỗi (`503`) |
| **2. Normal reprocess & Duplicate SQS message** | **PASS** | Job chuyển `failed → processed`; `processing_jobs` chuyển `completed`; message trùng lần 2 bị bỏ qua (`attempts=1`) |
| **3. Transient retry exhaustion (1..3 → DLQ) & Redrive** | **PASS** | 3 lần lỗi transient tăng `attempts=3` và throw để vào DLQ; sau khi redrive thành công, job chuyển `completed` / `processed` |
| **4. Terminal error ack (Corrupted XLSX)** | **PASS** | Ghi nhận `processing_jobs='failed'` & `file_jobs='failed'`, return cleanly (không retry vào DLQ) |

#### Triển khai & Kiểm thử trên AWS (`ap-southeast-2`, Account `963348789774`)
* **Hạ tầng đã triển khai (`infra/20-sqs.sh`, `21-sqs-lambdas.sh`):**
  * **SQS Queues:** `lambda-file-api-jobs` (`VisibilityTimeout=900s`, `maxReceiveCount=3`) và `lambda-file-api-jobs-dlq` (retention 7 ngày).
  * **SQS Interface VPC Endpoint:** Tạo trong `vpc-00c2860082f941555` (`subnet-0310fa3048f370809`) cho phép `job-producer` trong Private Subnet gọi `sqs:SendMessage`.
  * **Lambda & API GW:** `lambda-file-api-job-producer` gắn route `POST /process-job` trên API `re09mfu3ui`; `lambda-file-api-job-consumer` gắn SQS Event Source Mapping.
* **Kết quả kiểm thử trên AWS (`infra/22-sqs-test.sh`):**
  * **Tạo job lỗi đầu vào (`f954db7e-0c6d-4086-b413-da38df110d3a`):** Upload payload hỏng (`not-an-xlsx`) qua `POST /upload-to-s3` → `s3-processor` ghi nhận `status: "failed"`, `errorMessage: "Invalid Excel file: missing ZIP/OpenXML signature"`.
  * **Reprocess qua `POST /process-job`:** Producer trả `202` với `jobId: "e64a5729-e2bd-4640-ad02-84e02b4e0b11"`, `status: "queued"`. Sau 15s, `job-consumer` xử lý xong, giữ nguyên `status: "failed"` (lỗi terminal) và acknowledge message thành công.
  * **Duplicate SQS message & DLQ:** Gửi 2 message trùng `jobId: "26e57dc6-5a36-4ee3-a4e2-4f2d516fc5c6"` lên `lambda-file-api-jobs`; kiểm tra `ApproximateNumberOfMessages` trên `lambda-file-api-jobs-dlq` bằng `0` (xác nhận lỗi terminal không bị đẩy sang DLQ).

### 4.5. Nhận xét Kỹ thuật và Giới hạn Phạm vi
* **Tái sử dụng logic xử lý:** Cả `s3-processor` và `job-consumer` đều gọi chung `processExcelFile`, giúp tránh trùng lặp code parse và transaction PostgreSQL.
* **Phạm vi chưa kiểm chứng trực tiếp trên AWS:** Kịch bản lỗi transient 3 lần liên tiếp để message tự rơi vào DLQ trên AWS và stale-claim recovery `180s` mới kiểm chứng qua bộ `test:phase3` cục bộ.

---

## 5. Luồng Phân phối Sự kiện qua Outbox & SNS Fan-out (Phase 4)

> **Trạng thái:** **Deployed to AWS & Verified (SNS Topic, Filter Policies, SNS VPC Endpoint, Outbox `notificationStatus="published"` verified on AWS; Local test suite 5/5 PASS)** · Việc truy vấn trực tiếp bảng `audit_logs` / `daily_summaries` trên RDS và kịch bản cô lập lỗi bằng `reserved-concurrent-executions=0` được kiểm chứng ở local test suite, chưa kiểm tra trực tiếp trên RDS/AWS.

### 5.1. Mục đích và Vấn đề Giải quyết
Sau khi một file xử lý xong (`processed` hoặc `failed`), nhiều thành phần khác trong hệ thống cần phản ứng lại sự kiện này — ví dụ: ghi nhật ký kiểm toán (`audit_logs`) và cập nhật thống kê tổng hợp theo ngày (`daily_summaries`). Nếu nhồi toàn bộ logic đó vào hàm xử lý Excel, hàm chính sẽ chậm đi, khó bảo trì và dễ lỗi dây chuyền khi một dịch vụ vệ tinh gặp sự cố.

Hệ thống áp dụng mô hình **Transactional Outbox + SNS Fan-out**: phát sự kiện một lần và phân phối độc lập tới từng consumer qua các hàng đợi SQS riêng biệt.

### 5.2. Luồng Hoạt động
```mermaid
flowchart LR
    Proc["s3-processor / job-consumer"] -->|"Cùng transaction: file_jobs + outbox (pending)"| DB[("RDS PostgreSQL")]
    Proc -->|"Sau COMMIT: Fenced lease publish"| SNS["SNS Topic: file-processed"]
    SNS -->|"Filter: processed, failed"| QAudit["SQS: audit-queue"]
    SNS -->|"Filter: processed"| QSum["SQS: summary-queue"]
    QAudit --> CAudit["Lambda: audit-consumer"]
    QSum --> CSum["Lambda: summary-consumer"]
    CAudit -->|"INSERT audit_logs + dedup"| DB
    CSum -->|"UPSERT daily_summaries + dedup"| DB
```

1. **Ghi Outbox an toàn trong Transaction:** Khi `s3-processor` hoặc `job-consumer` hoàn tất cập nhật trạng thái `file_jobs`, nó ghi kèm một bản ghi sự kiện (`FILE_PROCESSED` hoặc `FILE_FAILED`) vào bảng `outbox` trong cùng PostgreSQL transaction. Nhờ vậy, thay đổi trạng thái file và việc tạo sự kiện luôn thành công hoặc rollback cùng nhau.
2. **Publish tách biệt tới SNS:** Sau khi database đã commit, hàm xử lý gửi sự kiện lên SNS Topic. Lưu ý rằng `outbox.status = 'published'` nghĩa là **SNS đã tiếp nhận sự kiện**, không đồng nghĩa tất cả consumer đã xử lý xong. Nếu SNS gặp lỗi tạm thời, trạng thái `processed` của file vẫn giữ nguyên, còn bản ghi `outbox` vẫn ở `pending` để luồng bảo trì gửi lại sau mà không phải parse lại Excel.
3. **Phân phối có chọn lọc (Fan-out & Filtering):** SNS tự động lọc và đẩy sự kiện sang hai SQS queue độc lập: `audit-queue` nhận cả sự kiện thành công lẫn thất bại, còn `summary-queue` chỉ nhận sự kiện thành công.
4. **Consumer xử lý & chống trùng lặp:** Hai Lambda consumer độc lập đọc message từ queue tương ứng để ghi bảng `audit_logs` và `daily_summaries`. Mỗi consumer đều lưu khóa chống trùng lặp vào database để đảm bảo dù nhận cùng một sự kiện nhiều lần, dữ liệu thống kê và nhật ký vẫn chính xác tuyệt đối.

### 5.3. Chi tiết Triển khai Kỹ thuật
* **Transactional Outbox (`src/lib/sns.ts`):**
  * Kích hoạt khi biến môi trường `SNS_TOPIC_ARN` được cấu hình trên `s3-processor` và `job-consumer`.
  * `outbox` được chèn với `notification_status = 'pending'`. Lời gọi `sns.publish()` thực hiện ngoài DB transaction với `lease_token` fencing (`MessageAttributes: { eventType, status }`).
* **SNS Topic & Subscriptions (`infra/30-sns.sh`, `31-sns-lambdas.sh`):**
  * **Topic:** `arn:aws:sns:ap-southeast-2:963348789774:lambda-file-api-file-processed`.
  * **Subscription 1 (`lambda-file-api-audit-queue` + `audit-dlq`):** Filter Policy `{"status": ["processed", "failed"]}` → `lambda-file-api-audit-consumer` (`src/handlers/auditConsumer.ts`, 128 MB, 30s, VPC) ghi `audit_logs`.
  * **Subscription 2 (`lambda-file-api-summary-queue` + `summary-dlq`):** Filter Policy `{"status": ["processed"]}` → `lambda-file-api-summary-consumer` (`src/handlers/summaryConsumer.ts`, 128 MB, 30s, VPC) `UPSERT` bảng `daily_summaries` (`processing_runs`, `total_rows`).
* **Consumer Deduplication (`consumer_processed_events`):** Mỗi consumer chèn `(consumer_name, event_id)` — dùng `outbox.event_id` ổn định thay vì `SNS/SQS MessageId` — trong cùng transaction với thao tác ghi `audit_logs` hoặc `daily_summaries`. Nhờ đó hệ thống idempotent trước cả SQS duplicate lẫn Outbox retry.

### 5.4. Kết quả Triển khai và Kiểm thử Thực tế

#### Kiểm thử Cục bộ (`npm run test:phase4` — 5/5 PASS)

| Kịch bản kiểm thử | Kết quả | Chi tiết xác minh |
| :--- | :---: | :--- |
| **1. `FILE_PROCESSED` fan-out (`audit` + `summary`)** | **PASS** | `outbox='published'`, `notification_status='published'`, ghi `audit_logs` và `daily_summaries` (`runs=1, rows=30`) |
| **2. Duplicate `eventId` idempotency** | **PASS** | `consumer_processed_events` bỏ qua bản ghi trùng ở cả 2 consumers (`audit_logs=1`, `runs=1`) |
| **3. Outbox SNS failure detection** | **PASS** | Khi `sns.publish` lỗi: `outbox='pending'` (`attempts=1`), `file_jobs.status='processed'`, `notification_status='pending'`, không throw |
| **4. SNS Filter Policy (`FILE_FAILED`)** | **PASS** | Chỉ `audit-queue` nhận `FILE_FAILED`; `summary-queue` không nhận (`daily_summaries` không đổi) |
| **5. Failure isolation** | **PASS** | `summary-consumer` lỗi DB không ảnh hưởng `audit-consumer` |

#### Triển khai & Kiểm thử trên AWS (`ap-southeast-2`, Account `963348789774`)
* **Hạ tầng đã triển khai:** SNS Topic, 2 cặp SQS Queue + DLQ kèm Filter Policies, **SNS Interface VPC Endpoint** trong `vpc-00c2860082f941555` (`subnet-0310fa3048f370809`), `audit-consumer` và `summary-consumer` (gắn SQS ESM), bật `SNS_TOPIC_ARN` trên `s3-processor` và `job-consumer`.
* **Kết quả kiểm thử end-to-end (`infra/32-sns-test.sh`):**
  * Upload `medium-1000rows.xlsx` với `fileId = 01b57c54-2d9e-4706-9875-41924b26cd92` → sau 15s, `GET /file/{id}` trả `status: "processed"`, `notificationStatus: "published"`, `rowCount: 1000`, `processedKey: "processed/01b57c54-2d9e-4706-9875-41924b26cd92/result.xlsx"`. Kết quả xác nhận Transactional Outbox và `sns.publish()` qua SNS VPC Endpoint hoạt động trên AWS.

### 5.5. Nhận xét Kỹ thuật và Giới hạn Phạm vi
* **Tách biệt trách nhiệm:** SNS chỉ làm nhiệm vụ định tuyến/phát sự kiện tới các SQS queue; toàn bộ thao tác ghi `audit_logs` và `daily_summaries` được thực hiện bởi hai Lambda consumer độc lập.
* **Phạm vi chưa kiểm chứng trực tiếp trên AWS:** Chưa truy vấn trực tiếp bảng `audit_logs` và `daily_summaries` trên RDS sau khi fan-out trên AWS, và chưa chạy thử nghiệm tắt `summary-consumer` (`reserved-concurrent-executions=0`) trên AWS (các kịch bản này đã pass trong `test:phase4` cục bộ).

---

## 6. Luồng Bảo trì Định kỳ & Phục hồi Outbox (Phase 5)

> **Trạng thái:** **Deployed to AWS & Verified (2 Schedules `ENABLED`, manual invoke `mode=all` verified against live RDS; Local test suite 4/4 PASS)** · Kịch bản chèn dữ liệu giả stuck job (`> 1h`) và pending outbox (`> 5m`) trực tiếp vào RDS thật chưa thực hiện (đã kiểm chứng qua local test suite).

### 6.1. Mục đích và Vấn đề Giải quyết
Trong hệ thống bất đồng bộ, có hai loại vấn đề vận hành phát sinh theo thời gian: (1) dữ liệu nhật ký (`audit_logs`) phình to dần cần được dọn dẹp định kỳ; và (2) một số job có thể bị treo vĩnh viễn do container crash giữa chừng, hoặc một số sự kiện `outbox` chưa kịp publish khi SNS gặp sự cố tạm thời.

**EventBridge Scheduler** tự động kích hoạt các tác vụ bảo trì và phục hồi này theo lịch trình cố định mà không cần con người can thiệp. Thành phần này chỉ chạy bảo trì nền, không thay thế luồng upload hay xử lý chính.

### 6.2. Luồng Hoạt động
1. **Dọn dẹp định kỳ hằng ngày (`01:00 UTC`):** Hệ thống quét và xóa các dòng nhật ký kiểm toán cũ hơn 30 ngày theo từng lô nhỏ (batch) để tránh khóa bảng kéo dài, sau đó ghi nhận một bản ghi đánh dấu lần bảo trì đã chạy.
2. **Phát hiện job treo & gửi lại Outbox (mỗi 5 phút):**
   * Hệ thống kiểm tra các job đang kẹt ở trạng thái đang xử lý (`processing` hoặc `uploading`) quá 1 giờ, chuyển chúng sang `timeout` để client có thể yêu cầu chạy lại qua SQS, đồng thời phát sự kiện `FILE_FAILED` vào bảng `outbox`.
   * Hệ thống quét các bản ghi `outbox` vẫn còn ở trạng thái `pending` quá 5 phút, dùng cơ chế khóa hợp tác (`lease_token`) để gửi lại lên SNS với `event_id` gốc (giúp các consumer vẫn chống trùng lặp an toàn). Nếu quá 3 lần thử vẫn thất bại, bản ghi outbox được đánh dấu `failed`.

### 6.3. Chi tiết Triển khai Kỹ thuật
* **Lambda Maintenance (`src/handlers/maintenance.ts`, `lambda-file-api-maintenance`, 256 MB, 300s, VPC):**
  * **`runCleanupAudit` (`mode: "daily"`):** Xóa `audit_logs` cũ hơn 30 ngày theo từng batch an toàn (`LIMIT 1000`), sau đó ghi bản ghi `MAINTENANCE_RUN`.
  * **`runDetectStuck` (`mode: "recovery"`):** Trong một `PoolClient` transaction, chuyển các job ở `processing` hoặc `uploading` quá `1 giờ` sang `timeout`, hủy `outbox` `pending` cũ của chúng, và ghi `outbox` `FILE_FAILED` (dùng `dedup_key = file_failed:<fileId>:<started_epoch>`); sau đó gọi `bestEffortFencedPublish` ngoài transaction.
  * **`runOutboxRetry` (`mode: "recovery"`):** Claim tối đa 20 bản ghi `outbox` `pending` (`created_at > 5 phút`, `locked_at IS NULL` hoặc lease hết hạn `> 10 phút`) bằng `FOR UPDATE SKIP LOCKED` + `lease_token`, `COMMIT` để giải phóng lock trước khi gọi SNS, và gọi `bestEffortFencedPublish` (giữ nguyên `event_id` gốc, ngưỡng `attempts >= 3` → `failed`).
* **EventBridge Scheduler (`infra/40-scheduler.sh`):**
  * **IAM Role:** `lambda-file-api-scheduler-role` (`scheduler.amazonaws.com` trust, quyền `lambda:InvokeFunction`).
  * `lambda-file-api-daily-maintenance`: `cron(0 1 * * ? *)` (UTC), Flexible Window 15 phút, payload `{"mode":"daily"}`, `State: ENABLED`.
  * `lambda-file-api-outbox-recovery`: `rate(5 minutes)` (UTC), Flexible Window OFF, payload `{"mode":"recovery"}`, `State: ENABLED`.

### 6.4. Kết quả Triển khai và Kiểm thử Thực tế

#### Kiểm thử Cục bộ (`npm run test:phase5` — 4/4 PASS)

| Kịch bản kiểm thử | Kết quả | Chi tiết xác minh |
| :--- | :---: | :--- |
| **1. Daily audit cleanup (30-day boundary, batching, idempotency)** | **PASS** | 5 bản ghi > 30 ngày bị xóa qua 3 batch (`batchSize=2`); bản ghi 29 ngày giữ nguyên; chạy lại lần 2 xóa 0 dòng |
| **2. Stalled job detection (`<= 1h` active vs `> 1h` stalled)** | **PASS** | Job 20m/45m giữ nguyên; job 90m/120m chuyển `timeout` + phát `FILE_FAILED`; chạy lại không tạo trùng |
| **3. Outbox retry (expired lease, preserved `event_id`, `attempts>=3`, fencing)** | **PASS** | Claim bản ghi `> 5m` & lease hết hạn `> 10m`, bỏ qua lease active & bản ghi mới; giữ nguyên `event_id` (`summary-consumer` dedup an toàn); `attempts=3` → `failed`; `lease_token` cũ bị từ chối khi lease bị thu hồi |
| **4. Manual invoke (`mode` omitted)** | **PASS** | Chạy cả `daily` và `recovery` tuần tự, trả kết quả tổng hợp |

#### Triển khai & Kiểm thử trên AWS (`ap-southeast-2`, Account `963348789774`)
* **Kết quả chạy `infra/41-scheduler-test.sh` trên AWS:**
  * Manual invoke `lambda-file-api-maintenance` (`{"source":"manual-test"}`) kết nối thành công tới RDS PostgreSQL trong VPC và trả về:
    `{"mode":"all","cleanupAudit":{"deletedRows":0,"batches":0},"detectStuck":{"stuckCount":0,"stuckFileIds":[],"failedNotificationsPublished":0},"outboxRetry":{"retriedCount":0,"successCount":0,"failedCount":0}}`.

### 6.5. Nhận xét Kỹ thuật và Giới hạn Phạm vi
* **Fenced Lease + `SKIP LOCKED`:** Giúp nhiều lượt chạy `recovery` (nếu chồng lấn) không tranh chấp cùng một dòng outbox và tránh giữ DB lock trong lúc chờ gọi mạng tới SNS.
* **Phạm vi chưa kiểm chứng trực tiếp trên AWS:** Chưa chèn dữ liệu giả stuck job (`> 1h`) hoặc pending outbox (`> 5m`) trực tiếp vào RDS thật để quan sát `detectStuck` / `outboxRetry` biến đổi bản ghi trên AWS (logic này đã được kiểm chứng đầy đủ trong `test:phase5`).

---

## 7. Chia sẻ Mã nguồn qua Lambda Layer & Kiến trúc Cache L1/L2 (Phase 6)

> **Trạng thái:** **Deployed to AWS & Verified (`lambda-file-api-common:1` attached to 8 Lambdas; L1 Container Cache & L2 ElastiCache Redis verified live on AWS; Local test suite 6/6 PASS + L2 Redis test)** · Thử nghiệm nâng cấp live Layer v1 → v2 và chờ hết hạn TTL 30s trên AWS được kiểm chứng ở local test suite.

### 7.1. Mục đích và Vấn đề Giải quyết
Khi hệ thống mở rộng lên 8 Lambda functions trong VPC, mỗi function đều cần thư viện kết nối PostgreSQL (`pg`), logger và hàm dựng HTTP response. Nếu đóng gói lặp lại vào từng file zip sẽ làm tăng kích thước deploy và khó đồng bộ phiên bản. Bên cạnh đó, các request đọc trạng thái `GET /file/{id}` lặp lại nhiều lần sẽ tốn thời gian truy vấn RDS nếu không có lớp đệm (cache).

Giai đoạn này giải quyết cả hai bài toán và phân định rõ ranh giới của ba khái niệm hay bị nhầm lẫn trong Lambda:
1. **Lambda Layer (`lambda-file-api-common`):** Chỉ dùng để chia sẻ **mã nguồn và thư viện tĩnh**, không chia sẻ bộ nhớ lúc chạy.
2. **L1 Container Cache:** Bộ nhớ đệm trong RAM của **từng execution environment** riêng lẻ, tốc độ cực nhanh (~0–1 ms) nhưng không chia sẻ sang container khác và mất khi container bị thu hồi.
3. **L2 ElastiCache Redis:** Bộ nhớ đệm **dùng chung qua mạng VPC** cho mọi Lambda container chạy song song, tự động fallback về PostgreSQL khi Redis lỗi.

### 7.2. Luồng Hoạt động Đọc Cache (`GET /file/{id}`)
```mermaid
flowchart LR
    Req["GET /file/{id}"] --> L1{"L1 Container Cache (RAM, TTL 30s)"}
    L1 -->|Hit| R1["Trả về (0-1 ms)"]
    L1 -->|Miss| L2{"L2 ElastiCache Redis (VPC, TTL 30s)"}
    L2 -->|Hit| Fill1["Ghi vào L1 & trả về (1-2 ms)"]
    L2 -->|"Miss / Redis lỗi"| DB[("RDS PostgreSQL")]
    DB --> Fill2["Ghi vào L2 + L1 & trả về"]
```

1. Khi client gọi `GET /file/{id}`, Lambda `file-query` kiểm tra **L1 Container Cache** trong RAM trước. Nếu trúng và còn hạn 30 giây, kết quả được trả về ngay lập tức.
2. Nếu L1 không có (hoặc nhận tham số `?skipLocalCache=true`), hàm kiểm tra tiếp **L2 ElastiCache Redis**. Nếu trúng, hàm cập nhật lại L1 rồi trả kết quả.
3. Nếu cả L1 và L2 đều trượt (hoặc Redis gặp lỗi/timeout), hàm truy vấn **RDS PostgreSQL**, ghi ngược kết quả vào cả L2 và L1 rồi trả về client. Riêng endpoint `GET /file/{id}/rows` luôn truy vấn trực tiếp PostgreSQL để đảm bảo phân trang chính xác.

### 7.3. Chi tiết Triển khai Kỹ thuật
* **Phase 6A — Lambda Layer (`infra/50-layer.sh`, `scripts/build-layer.mjs`, `scripts/package.sh`):**
  * Chỉ đưa các module hạ tầng dùng chung (`pg-helper`, `logger`, `response-builder` và thư viện `pg` gồm 13 packages trong dependency tree) vào `layer/nodejs/node_modules/<pkg>/{package.json,index.js,index.d.ts}` (tương thích `nodejs24.x` CommonJS `NODE_PATH=/opt/nodejs/node_modules`). Business logic (`excelProcessor`, `excelGenerator`, `excelParser`, `multipartParser`) và Phase 1 handlers giữ nguyên trong từng function package.
  * `tsconfig.json` map `paths` (`pg-helper`, `logger`, `response-builder` → `src/layer/*.ts`) với `declaration: true`; `scripts/package.sh` loại trừ các package này khỏi zip của 8 VPC functions (`with-layer`), và `logger` đính kèm `layerVersion` (`LAYER_VERSION`).
* **Phase 6B — L1 Container Cache & Pool Rotation (`src/handlers/fileQuery.ts`, `src/layer/pg-helper.ts`):**
  * Bounded `Map` (`MAX_CACHE_SIZE = 500`, `CACHE_TTL_MS = 30,000 ms`, lazy TTL eviction + LRU) ở module scope kèm `CONTAINER_ID`, `COLD_START_AT`, `invocationCount`, và `source: 'container-cache' | 'elasticache-redis' | 'database'`.
  * Secrets Manager cache trong `pg-helper.ts` có TTL 10 phút và tự động reset `pg.Pool` khi gặp mã lỗi xác thực PostgreSQL `28P01`/`28000`.
* **Phase 6C — L2 ElastiCache Redis (`infra/52-elasticache.sh`, `src/lib/redis.ts`):**
  * Cụm Redis `lambda-file-api-redis` (`cache.t4g.micro`, engine `redis`, endpoint `lambda-file-api-redis.xdvixy.0001.apse2.cache.amazonaws.com:6379`), Security Group `sg-0c1334c60aea53be6` mở TCP `6379` từ `SG_LAMBDA` (`sg-066d3bf704547d093`).
  * `ioredis` cấu hình `connectTimeout = 1000 ms`, `commandTimeout = 500 ms`, `maxRetriesPerRequest = 1`, tự động fallback về PostgreSQL khi Redis không phản hồi.

### 7.4. Kết quả Triển khai và Kiểm thử Thực tế

#### Kiểm thử Cục bộ (`npm run test:phase6` — 6/6 PASS + L2 Redis Test)

| Kịch bản kiểm thử | Kết quả | Chi tiết xác minh |
| :--- | :---: | :--- |
| **1. Layer layout & module resolution** | **PASS** | Đủ `pg` + `pg-helper`/`logger`/`response-builder` (`package.json`, `index.js`, `index.d.ts`) |
| **2. Cold start vs Warm hit & `/rows` bypass** | **PASS** | Request 1 `isColdStart=true, source='database'`; Request 2 `source='container-cache'` (0 DB query); `/rows` luôn `source='database'` |
| **3. TTL expiration & refresh** | **PASS** | Trong TTL trả dữ liệu cũ (`container-cache`); sau khi hết TTL tự truy vấn lại DB (`database`) |
| **4. Bounded LRU eviction (`MAX_CACHE_SIZE=2`)** | **PASS** | Evict entry ít dùng gần nhất khi đầy |
| **5. Concurrent container isolation** | **PASS** | Hai module instances có `containerId` khác nhau và đều cold-miss độc lập |
| **6. Auth error (`28P01`) pool invalidation** | **PASS** | Tự động đóng và reset pool stale khi gặp lỗi xác thực |
| **7. L2 Redis cross-container share & fallback** | **PASS** | Hai container L1 tách biệt chia sẻ dữ liệu qua L2 Redis (`0` DB query ở container 2); tự fallback về PostgreSQL khi Redis ngắt kết nối |

#### Triển khai & Kiểm thử trên AWS (`ap-southeast-2`, Account `963348789774`)
* **Phase 6A — Lambda Layer (`infra/50-layer.sh`):**
  * Đóng gói `lambda-file-api-common-layer.zip` (`164K`) chứa `pg` (13 packages) + 3 shared modules.
  * Publish `arn:aws:lambda:ap-southeast-2:963348789774:layer:lambda-file-api-common:1` và gắn cho cả **8** VPC Lambda functions (`upload-to-s3`, `s3-processor`, `file-query`, `job-producer`, `job-consumer`, `audit-consumer`, `summary-consumer`, `maintenance`).
* **Phase 6B — L1 Container Cache (`infra/51-cache-test.sh` trên `GET /file/01b57c54-2d9e-4706-9875-41924b26cd92`):**
  * **Sequential (`req=1..6`):** `req=1` cold start (`containerId=3a6f86c9`, `isColdStart=true`, `source=database`, `status=processed`); `req=2..6` đều hit cache trên cùng execution environment (`containerId=3a6f86c9`, `isColdStart=false`, `source=container-cache`).
  * **Concurrent (`concurrent=1..6`):** Cả 6 request song song vẫn được định tuyến vào cùng warm container `3a6f86c9` (`source=container-cache`) do thời gian phản hồi từ RAM rất ngắn.
* **Phase 6C — L2 ElastiCache Redis (`infra/53-redis-test.sh` trên `fileId=01b57c54-2d9e-4706-9875-41924b26cd92`):**

| Tầng đọc dữ liệu | Nguồn (`source`) | `latencyMs` đo được | Ghi chú |
| :--- | :---: | :---: | :--- |
| **1. Cold / DB Miss** (lần đầu, Secrets Manager + PG pool init) | `database` | `779 ms` | `containerId=e481dfbe`; ghi ngược vào Redis + L1 |
| **2. L2 ElastiCache Hit** (`?skipLocalCache=true`, 3 lần) | `elasticache-redis` | `1 ms`, `2 ms`, `2 ms` | Dùng chung được giữa các Lambda containers |
| **3. L1 Container Cache Hit** (2 lần) | `container-cache` | `1 ms`, `0 ms` | In-process RAM, chỉ có hiệu lực trên cùng container |

### 7.5. Nhận xét Kỹ thuật và Giới hạn Phạm vi
* **Lưu ý thực nghiệm ElastiCache engine:** AWS CLI `create-cache-cluster` không hỗ trợ trực tiếp `--engine valkey` (yêu cầu `create-replication-group`), nên hệ thống triển khai single-node `cache.t4g.micro` với `--engine redis`.
* **Phạm vi chưa kiểm chứng trực tiếp trên AWS:** Chưa thực hiện nâng cấp live Layer v1 → v2 và bài test chờ 31 giây hết hạn TTL sau khi `UPDATE` DB trực tiếp trên AWS (đã kiểm chứng trong `test:phase6`).

---

## 8. Tổng kết Kiến trúc và Kết quả Kỹ thuật Hệ thống

> **Trạng thái:** **Completed (Phases 1–6 Implemented, Tested Locally, and Deployed/Verified on AWS `ap-southeast-2`, Account `963348789774`)**.

### 8.1. Tổng hợp Hệ thống Hoàn chỉnh
1. **Ranh giới đồng bộ & streaming (Phase 1):** Xác định trần upload thực tế ~4.50 MiB raw qua API Gateway/Lambda `BUFFERED` do Base64 inflation (+33.3%), tối ưu CPU theo RAM (1,024 MB nhanh hơn 10.04× so với 128 MB), và streaming tải về tới 190 MiB qua Function URL `RESPONSE_STREAM`.
2. **Upload file lớn & ACID Persistence (Phase 2):** Vượt trần ~4.50 MiB bằng Presigned URL (`POST /upload-to-s3`) → S3 `input/*.xlsx` → `s3-processor` trong VPC → transaction PostgreSQL (`file_jobs`, `file_records`) → `processed/{fileId}/result.xlsx` (ngăn vòng lặp S3).
3. **Reprocessing & Cô lập lỗi (Phase 3):** `POST /process-job` chuyển nguyên tử `failed/timeout → pending` và đẩy vào SQS (`VisibilityTimeout=900s`, `maxReceiveCount=3` → DLQ), tái sử dụng `processExcelFile` kèm `processing_jobs` (`180s` stale recovery).
4. **Fan-out & Outbox (Phase 4):** Ghi `outbox` (`FILE_PROCESSED` / `FILE_FAILED`) trong cùng transaction với `file_jobs`, publish qua SNS VPC Endpoint tới `audit-queue` (`processed`, `failed`) và `summary-queue` (`processed`), deduplicate độc lập qua `consumer_processed_events`.
5. **Tự động bảo trì & Phục hồi (Phase 5):** EventBridge Scheduler (`daily-maintenance` `cron(0 1 * * ? *) UTC` và `outbox-recovery` `rate(5 minutes) UTC`) dọn `audit_logs > 30 ngày`, timeout job kẹt `> 1 giờ`, và retry `outbox` bằng `FOR UPDATE SKIP LOCKED` + `lease_token`.
6. **Code Reuse & Caching (Phase 6):** Tách `pg`, `pg-helper`, `logger`, `response-builder` vào Lambda Layer `lambda-file-api-common:1` (`164K`), dùng bounded LRU/TTL L1 container cache (30s, `0–1 ms`) trên `GET /file/{id}`, và bổ sung L2 ElastiCache Redis `cache.t4g.micro` (`1–2 ms` vs `779 ms` cold DB miss).

### 8.2. Kết luận và Trade-off Kiến trúc
* **Kết quả kiểm chứng:** Toàn bộ 6 giai đoạn đã triển khai và xác minh end-to-end trên AWS (`ap-southeast-2`) kèm 6 bộ test cục bộ (`test:local` 4/4, `test:phase2` 8/8, `test:phase3` 5/5, `test:phase4` 5/5, `test:phase5` 4/4, `test:phase6` 6/6).
* **Phạm vi kiểm chứng cục bộ:** Một số kịch bản biên (concurrent duplicate S3 invoke, transient retry 3 lần vào DLQ, `summary-consumer` reserved concurrency `0`, stuck job `> 1h` trên RDS, và Layer v1 → v2 live upgrade) được kiểm chứng bằng local mock test suite thay vì tạo lỗi/tải nhân tạo trực tiếp trên RDS/AWS.
* **Trade-off chi phí & bảo mật:** Dùng chung `lambda-file-api-execution-role` cho các Lambdas (tối giản cho mục đích học tập, khác với strict per-function role trong production) và đặt RDS/Redis trong Private Subnet dùng 3 VPC Interface Endpoints (Secrets Manager, SQS, SNS) + S3 Gateway Endpoint thay cho NAT Gateway hoặc RDS Proxy.


---

## 9. Service Health & Incident Management Platform — Phase A (Foundation)

> **Trạng thái Phase A:** **Locally verified (code, templates, SQL & unit tests); AWS deployment & live verification Blocked** (chưa có SAM CLI trên máy và AWS CLI credentials hiện hết hạn `InvalidClientTokenId`; chưa có phê duyệt deploy tài nguyên trả phí).

### 9.1. Thành phần đã hoàn thiện cục bộ
- **3 SAM/CloudFormation Templates:**
  - `template-network.yaml` (`shm-network-{env}`): VPC `10.0.0.0/16`, 1 Public Subnet, conditional Single-AZ NAT Gateway (`EnableNatGateway`), 2 Private Subnets, S3 Gateway Endpoint, Security Groups (`sg-lambda`, `sg-aurora`, `sg-redis`).
  - `template-database.yaml` (`shm-database-{env}`): Aurora PostgreSQL Serverless v2 (`0–2 ACU`, `SecondsUntilAutoPause: 300`, parameterized `AuroraEngineVersion`), 1 Writer `db.serverless`, `DeletionPolicy: Retain` & `UpdateReplacePolicy: Retain` trên Cluster, Writer Instance, và `shm/{env}/db-credentials`.
  - `template.yaml` (`service-health-monitor-{env}`): Cognito User Pool & SPA Client, HTTP API (`$default`, JWT authorizer, access logs), Private S3 + OAC + CloudFront Function SPA rewrite (`/index.html` trên `/*`, không mask `/api/*`), `CommonLayer`, và 4 Lambdas (`health`, `info`, `workspace-api`, `invitation-handler`) với per-function least-privilege IAM roles (không đặt `VpcConfig` ở `Globals.Function`).
- **Database Migration (`sql/shm/001_phase_a_foundation.sql`):** Tạo bảng `users`, `workspaces`, `workspace_members`, `invitations` (kèm `idx_invitations_pending` và `ON DELETE SET NULL` trên `accepted_by`).
- **Backend TypeScript (`backend/`):** Triển khai `pgHelper.ts`, `logger.ts` (ẩn trường nhạy cảm), `responseBuilder.ts`, `auth.ts` (`ensureUser`, `owner/admin/responder/viewer` RBAC), `health.ts`, `info.ts`, `workspaceApi.ts` (tạo workspace & transfer ownership trong 1 ACID TX), `invitationHandler.ts` (`sha256` token_hash, gửi SES đồng bộ, hủy invite khi SES lỗi, accept `FOR UPDATE`).
- **Frontend React 18 + Vite (`frontend/`):** Login/SignUp/Confirm UI (Cognito), Workspace switcher/CRUD, Member/Role management, Transfer ownership, Invitation form, `/accept-invite`, `/status/:slug` SPA route placeholder, và banner tự động retry khi Aurora cold-resume (`503/504`).

### 9.2. Phân loại Kết quả Kiểm chứng
| Hạng mục | Trạng thái | Bằng chứng |
|---|---|---|
| Backend SAM packaging & unit tests (`npm --prefix backend run build && npm --prefix backend test`) | **Locally verified** | `prepare-sam.mjs` tạo `backend/dist/` + `backend/dist-layer/`; `tsc` pass; 3/3 tests trong `backend/tests/phaseA.test.ts` PASS |
| Frontend TypeScript & Vite production build (`npm --prefix frontend run build`) | **Locally verified** | `tsc -b` + `vite build` pass (`104 modules`, `dist/index.html` + bundle `266.36 kB`) |
| Legacy Phase 1–6 TypeScript check (`npm run build:check`) | **Locally verified** | `tsc --noEmit` exit code `0` (zero regressions) |
| `sam validate --lint` & `sam build --template-file template.yaml` (WSL + `nvm` Node 24) | **Locally verified** | `template.yaml` valid; `.aws-sam/build/CommonLayer/nodejs/node_modules/` chứa `pg`, `@aws-sdk/client-secrets-manager`, `@aws-sdk/client-ses`; các function artifacts sạch `handlers/*.js` |
| Verify Aurora `0 ACU` minor version, `max_connections` & Deploy 3 stacks lên `ap-southeast-2` | **Planned** | Chờ xác nhận phê duyệt chi phí & lệnh deploy của user |


---

## 10. Service Health & Incident Management Platform — Phase B (Monitoring, SSRF & Outbox)

> **Trạng thái Phase B:** **Locally verified (code, SAM templates, SQL & unit tests); AWS deployment & live integration tests Planned** (chờ phê duyệt triển khai lên `ap-southeast-2`).

### 10.1. Quyết định Kiến trúc & Dịch vụ AWS (Learning-First)
1. **Shared EventBridge Scheduler (`rate(1 minute)`) cho `health-check-dispatcher` & `outbox-publisher`:**
   - Giải quyết bài toán lập lịch cho hàng chục monitor/outbox events mà không cần tạo EventBridge schedule riêng cho từng monitor.
   - Luồng dữ liệu: `ScheduleV2 (1m)` → `FOR UPDATE SKIP LOCKED` claim batch → `dispatch_lease_token` / `lease_token` → SQS / SNS.
   - Trade-off: Độ phân giải tối thiểu 1 phút (phù hợp `interval_seconds IN (60,180,300,600,900)`), chi phí ước tính thấp ở quy mô thực tập (~43,200 invocations/tháng/schedule).
2. **Amazon SQS + DLQ (`shm-health-check-queue`, `shm-audit-q`, `shm-summary-q`):**
   - Tách pha lập lịch khỏi pha thực thi outbound HTTP/HTTPS probes và consumer DB writes, giới hạn burst bằng `ReservedConcurrentExecutions` (`health-check-worker: 10`, `audit-consumer: 5`, `summary-consumer: 5`), và cô lập lỗi lặp lại vào DLQ (`maxReceiveCount = 3`).
   - SQS Standard cung cấp **at-least-once**, nên `health-check-worker` fence bằng `dispatch_lease_token` còn `audit-consumer` / `summary-consumer` deduplicate bằng `consumer_processed_events`.
3. **Amazon SNS (`shm-domain-events`) + Filter Policy:**
   - Fan-out sự kiện đã commit từ `outbox-publisher` tới các consumer độc lập (`audit-consumer` nhận tất cả; `summary-consumer` lọc `event_type = MONITOR_STATUS_CHANGED`), sẵn sàng gắn thêm `notification-persister` ở Phase C mà không sửa producer.

### 10.2. Thành phần đã triển khai cục bộ
- **SQL Migration (`sql/shm/002_phase_b_monitoring.sql`):** `services`, `monitors` (kèm `UNIQUE(workspace_id, monitor_id)`, composite FK `(workspace_id, service_id)`, `dispatch_lease_token`, `cooldown_until`), `health_check_results` (composite FK `(workspace_id, monitor_id)`), `maintenance_windows`, `outbox`, `audit_logs` (`ON DELETE SET NULL`), `daily_service_summaries`, `consumer_processed_events`.
- **SSRF Validator & Prober (`backend/src/layer/ssrfValidator.ts`):** Chặn scheme ngoài `http/https`, URL credentials, port ngoài `80/443/8080/8443`, loopback (`127.0.0.0/8`, `::1`, `::ffff:127.0.0.1`), RFC1918, IMDS (`169.254.0.0/16`, `fe80::/10`), CGNAT (`100.64.0.0/10`), ULA (`fc00::/7`); pin IP đã resolve, tắt auto-redirect mặc định (hoặc re-validate tối đa 3 hops), cap response body `64 KB`, timeout `<= 15s`.
- **Backend Handlers (`backend/src/handlers/`):** `monitorApi.ts` (Services/Monitors/Maintenance CRUD + quota 50 monitors/workspace), `healthCheckDispatcher.ts` (kèm SQS `SendMessageBatch` compensation), `healthCheckWorker.ts` (`dispatch_lease_token` fencing, maintenance counter reset, cooldown anti-flapping), `outboxPublisher.ts`, `auditConsumer.ts`, `summaryConsumer.ts`.
- **SAM Template (`template.yaml`):** Thêm 3 SQS queues + 3 DLQs, SNS `DomainEventsTopic`, subscriptions, và 6 VPC Lambdas với per-function least-privilege IAM roles.
- **Frontend (`frontend/src/components/MonitoringPanel.tsx`):** Quản lý Services, Monitors (pause/resume), Check History + biểu đồ latency SVG, và Maintenance Windows.

### 10.3. Phân loại Kết quả Kiểm chứng
| Hạng mục | Trạng thái | Bằng chứng |
|---|---|---|
| Backend SAM build & unit tests (`npm --prefix backend run build && npm --prefix backend test`) | **Locally verified** | **8/8 tests PASS** (3 Phase A + 5 Phase B: SSRF, `monitorApi`, dispatcher compensation, worker lease/maintenance/cooldown, outbox + consumers idempotency) |
| Frontend TypeScript & Vite build (`npm --prefix frontend run build`) | **Locally verified** | `tsc -b` + `vite build` pass (`105 modules`, `dist/assets/index-DRYRjDfO.js 273.65 kB`) |
| Legacy Phase 1–6 TypeScript check (`npm run build:check`) | **Locally verified** | `tsc --noEmit` exit code `0` |
| `sam validate --lint` & `sam build --template-file template.yaml` (WSL + `nvm` Node 24) | **Locally verified** | `template.yaml` valid; `.aws-sam/build` build thành công `CommonLayer` (gồm `pg`, `secrets-manager`, `ses`, `sns`, `sqs`) và toàn bộ 10 functions |
| Live AWS deploy & integration tests (`ap-southeast-2`) | **Planned** | Chưa deploy theo ràng buộc chỉ triển khai local |


---

## 11. Service Health & Incident Management Platform — Phase C (Incidents, WebSocket & Multi-Channel Notifications)

> **Trạng thái Phase C:** **Locally verified (backend, frontend, SQL, SAM validation & SAM build); AWS live integration & Android Gradle build Planned/Not yet executed locally** (chưa deploy lên `ap-southeast-2` theo ràng buộc chỉ triển khai local).

### 11.1. Thành phần đã triển khai cục bộ
- **Database Migration (`sql/shm/003_phase_c_incidents_notifications.sql`):** `escalation_policies`, `incidents` (`idx_incidents_open_monitor`, `idx_incidents_escalation`), `incident_monitors`, `incident_assignments`, `incident_events`, `incident_comments`, `notifications` (`UNIQUE(user_id, source_event_id)`), `notification_deliveries` (`UNIQUE(notification_id, channel)`, `lease_token`, `locked_at`), `notification_preferences`, `device_tokens`, `ws_connections`, `ws_tickets`.
- **Incident Lifecycle & Escalation (`backend/src/handlers/`):**
  - Mở rộng `healthCheckWorker.ts`: tự động tạo `auto` incident (`ON CONFLICT DO NOTHING` với `idx_incidents_open_monitor`) khi monitor chuyển `'down'`, và tự động resolve khi tất cả `incident_monitors` đã `'up'` (`auto_resolve_on_recovery = TRUE`).
  - `incidentApi.ts`: CRUD incidents, acknowledge, status transitions (`resolved` là terminal → `409 Conflict` nếu reopen), assign responder, comments + `@mention`, public updates, escalation policies.
  - `maintenance.ts` (`rate(5 minutes)`): escalation sweep bỏ qua maintenance window đang `suppress_alerts = TRUE`, kèm dọn `ws_tickets` hết hạn.
- **WebSocket & Durable Delivery Outbox:**
  - `ticketGenerator.ts` (`POST /api/ws/ticket` 30s single-use), `wsAuthorizer.ts` (`Timeout: 20s`, `connectionTimeoutMillis: 15000`, atomic `UPDATE ... RETURNING user_id`, minimal `{ userId }` context), `wsConnect.ts` (`Timeout: 10s`), `wsDisconnect.ts`.
  - `notificationPersister.ts` (lưu `notifications` + `'pending'` `notification_deliveries` trong 1 ACID TX + fast-path enqueue), mở rộng `outboxPublisher.ts` (1m sweep phục hồi delivery bị kẹt), `wsBroadcaster.ts` (xóa `410 GoneException`), `emailSender.ts` (bỏ qua `email_bounced = TRUE`), `pushSender.ts` (FCM HTTP v1 qua SNS Mobile Push + deactivate token khi `UNREGISTERED`), `notificationApi.ts`, `bounceHandler.ts`.
- **SAM Templates (`template-database.yaml`, `template.yaml`):** Thêm `FcmServiceAccountSecret` (`Retain`), `WebSocketApi`, 5 SQS queues + 5 DLQs, và toàn bộ 12 Phase C Lambdas với per-function least-privilege IAM roles.
- **Frontend (`frontend/src/components/`):** `IncidentPanel.tsx` và `NotificationCenter.tsx` (kết nối WS qua ticket + REST catch-up + channel toggles).
- **Minimal Android Companion App (`android/`):** Kotlin project tối giản (Login/JWT, `POST /api/devices/register`, `ShmFirebaseMessagingService` phân biệt visible vs best-effort silent push, danh sách open incidents + Acknowledge / Resolve, kèm `ShmPayloadParserTest.kt`).

### 11.2. Phân loại Kết quả Kiểm chứng
| Hạng mục | Trạng thái | Bằng chứng |
|---|---|---|
| Backend SAM build & unit tests (`npm --prefix backend run build && npm --prefix backend test`) | **Locally verified** | **12/12 tests PASS** (3 Phase A + 5 Phase B + 4 Phase C) |
| Frontend TypeScript & Vite build (`npm --prefix frontend run build`) | **Locally verified** | `tsc -b` + `vite build` pass (`107 modules`, `dist/assets/index-BhwYmRuT.js 284.52 kB`) |
| Legacy Phase 1–6 TypeScript check (`npm run build:check`) | **Locally verified** | `tsc --noEmit` exit code `0` |
| `sam validate --lint` (`template-database.yaml`, `template.yaml`) & `sam build --template-file template.yaml` | **Locally verified** | Valid SAM templates; `.aws-sam/build` đóng gói `CommonLayer` (gồm `@aws-sdk/client-apigatewaymanagementapi`) và 22 functions |
| Android companion app (`android/`) | **Code written / Not compiled locally** | Thiếu Gradle wrapper (`gradlew`) & `google-services.json` trong local repo; chưa chạy Gradle build/test |
| Live AWS WebSocket `$connect`, SES email, SNS→FCM push & Aurora auto-pause integration | **Planned** | Chưa deploy lên AWS (`ap-southeast-2`) |


---

## 12. Service Health & Incident Management Platform — Phase D (Public Status Page & Reliability Reports)

> **Trạng thái Phase D:** **Locally verified (backend, frontend, SQL, SAM validation & SAM build); AWS live integration tests Planned** (chưa deploy lên `ap-southeast-2` theo ràng buộc chỉ triển khai local).

### 12.1. Thành phần đã triển khai cục bộ
- **Database Migration (`sql/shm/004_phase_d_reports.sql`):**
  - Thêm partial indexes cho Public Status Page (`idx_services_public`, `idx_incidents_public`, `idx_maint_public`).
  - Tách `scheduled_reports` (cấu hình lịch, `next_run_at`, `lease_token`, `locked_at`, `consecutive_failures`, `enabled`) và `report_runs` (từng lần chạy manual/scheduled với `occurrence_key UNIQUE`, `enqueued_at`, `lease_token`, `locked_at`, `status`, `attempts`, `s3_key`).
- **Reliability Metrics & Streaming Exporter (`backend/src/layer/reliabilityExporter.ts`):**
  - Tính Uptime % (loại trừ `in_maintenance`, trả `null`/`"N/A"` khi `effectiveChecks = 0`), Avg/P95 latency, MTTA/MTTR (`null`/`"N/A"` khi chưa có ack/resolve), và Incident Downtime (`mergeIncidentDowntimeMinutes` cắt theo `[periodStart, periodEnd]`, gộp các khoảng chồng lấn chống tính trùng, tính tới `periodEnd` cho incident chưa resolve).
  - Xuất streaming CSV và `ExcelJS.stream.xlsx.WorkbookWriter` ra `/tmp` (giới hạn `50,000` rows / `25 MB`), upload S3 và luôn xóa file `/tmp` trong khối `finally`.
- **Backend Handlers (`backend/src/handlers/`):**
  - `statusPageApi.ts` (`GET /api/public/status/{slug}`): không yêu cầu JWT, trả `404` nếu `status_page_enabled = FALSE` hoặc slug không tồn tại, chỉ trả `services`/`incidents`/`incident_events`/`maintenance_windows` có `is_public = TRUE`, kèm `Cache-Control: public, max-age=15`.
  - `workspaceApi.ts` & `monitorApi.ts`: bổ sung `PATCH /api/workspaces/{workspaceId}/status-page` và `PATCH /api/workspaces/{workspaceId}/services/{serviceId}` (`owner`/`admin`).
  - `reportApi.ts`: metrics API, manual export (`202` + fast-path SQS với dual-write recovery qua `enqueued_at IS NULL`), presigned S3 `GET` download (5 phút), và CRUD `report-schedules` (`cron-parser` + IANA timezone).
  - `reportGenerator.ts`: tách rõ **Schedule Sweep (`ScheduleV2 rate(5 minutes)`)** và **SQS Worker (`Timeout: 120s`, `VisibilityTimeout: 720s`, DB lease `5m`)**. Chống enqueue trùng bằng kiểm tra `enqueued_at`/`status`/`attempts`, trả `batchItemFailures` nếu gặp active lease `< 5m`, hoàn tất trong 1 ACID TX (`report_runs = 'completed'`, cập nhật `next_run_at`, ghi `outbox('REPORT_GENERATED')`), và tạm dừng schedule (`enabled = FALSE`) sau `5` chu kỳ lỗi DLQ liên tiếp.
  - `maintenance.ts`: bổ sung dọn `health_check_results > 90 ngày` theo batch `5,000` dòng.
- **SAM Template (`template.yaml`):** Thêm `ReportsBucket` (private, `AES256`, lifecycle 30 ngày), `ReportDLQ`, `ReportQueue` (`VisibilityTimeout: 720s`), `RouteSettings` throttle trên `GET /api/public/status/{slug}`, `StatusPageApiFunction`, `ReportApiFunction`, `ReportGeneratorFunction` (`512 MB`, `Timeout: 120s`, `ReservedConcurrentExecutions: 2`).
- **Frontend (`frontend/src/`):** `PublicStatusPage.tsx` (thay placeholder `/status/:slug`) và `ReportsPanel.tsx` (metrics cards, export CSV/XLSX, presigned download, scheduled reports).

### 12.2. Phân loại Kết quả Kiểm chứng
| Hạng mục | Trạng thái | Bằng chứng |
|---|---|---|
| Backend SAM build & unit tests (`npm --prefix backend run build && npm --prefix backend test`) | **Locally verified** | **16/16 tests PASS** (3 Phase A + 5 Phase B + 4 Phase C + 4 Phase D: public isolation, metrics/overlap/N/A, streaming CSV/XLSX + DST cron, concurrency/duplicate sweep/lease NACK/DLQ recovery & pause) |
| Frontend TypeScript & Vite build (`npm --prefix frontend run build`) | **Locally verified** | `tsc -b` + `vite build` pass (`109 modules`, `dist/assets/index-B6FyJgmy.js 291.17 kB`) |
| Legacy Phase 1–6 TypeScript check (`npm run build:check`) | **Locally verified** | `tsc --noEmit` exit code `0` |
| `sam validate --lint` & `sam build --template-file template.yaml` | **Locally verified** | `template.yaml` valid; `.aws-sam/build` đóng gói `CommonLayer` (gồm `exceljs`, `cron-parser`, `@aws-sdk/lib-storage`, `@aws-sdk/s3-request-presigner`) và toàn bộ 25 functions |
| Live AWS Public Status Page via CloudFront, S3 Presigned Download & 5m Scheduled Reports | **Planned** | Chưa deploy lên `ap-southeast-2` |


---

## 13. Service Health & Incident Management Platform — Phase E (Observability, Security Audit & Hardening)

> **Trạng thái Phase E:** **Locally verified (security audit, hardening, CloudWatch IaC, SAM validation & SAM build); Live AWS observability & deployment verification Planned** (chưa deploy lên `ap-southeast-2`).

### 13.1. Các phát hiện Audit & Biện pháp Hardening đã triển khai
1. **Log Redaction & EMF Metrics (`backend/src/layer/logger.ts`, `healthCheckWorker.ts`, `reportGenerator.ts`):**
   - Nâng cấp `logger.ts` từ lọc key top-level sang **lọc đệ quy** nested objects/arrays và scrub `Bearer <jwt>` cũng như query-string `?token=`, `?ticket=`, `?password=`, `?secret=` trong chuỗi/lỗi.
   - Bổ sung CloudWatch Embedded Metric Format (`emitMetric`) phát metrics `HealthCheckLatencyMs`, `HealthCheckFailures`, `ReportsGenerated` vào namespace `SHM/Platform` qua stdout mà không tốn phí `PutMetricData` API.
2. **CloudFront Security Headers & WebSocket Log Hygiene (`template.yaml`):**
   - Thêm `FrontendResponseHeadersPolicy` (`Strict-Transport-Security`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy`, `Content-Security-Policy`) gắn vào `DefaultCacheBehavior`.
   - Bật `DataTraceEnabled: false` trên `WebSocketStage` để không bao giờ log query string `?ticket=`.
3. **IAM Least Privilege (25/25 Dedicated Roles):**
   - Tách IAM Role riêng biệt cho từng Lambda trước đây dùng chung (`InfoFunctionRole`, `MaintenanceRole`, `TicketGeneratorRole`, `WsAuthorizerRole`, `WsConnectRole`, `WsDisconnectRole`, `StatusPageApiRole`) — toàn bộ 25 Lambda functions có 25 IAM Roles riêng, không có `Resource: "*"`.
4. **CloudWatch Dashboard, Alarms, Budget & Insights (`template.yaml`, `docs/CLOUDWATCH_INSIGHTS_QUERIES.md`):**
   - Thêm `OpsAlertsTopic`, `ShmOperationsDashboard` (`SHM-Operations-{env}`), Alarms cho DLQs (`HealthCheckDLQ`, `NotifIngestDLQ`, `ReportDLQ` > 0), `HealthCheckWorkerErrorsAlarm`, `AuroraConnectionsHighAlarm` (`DatabaseConnections > 80`), và `MonthlyCostBudget` (`$15/tháng`, condition `HasBillingAlertEmail`).
   - Lưu 5 truy vấn Logs Insights theo `correlationId` tại `docs/CLOUDWATCH_INSIGHTS_QUERIES.md`.

### 13.2. Phân loại Kết quả Kiểm chứng
| Hạng mục | Trạng thái | Bằng chứng |
|---|---|---|
| Backend Phase A–E tests (`npm --prefix backend test`) | **Locally verified** | **20/20 tests PASS** (Phase A 3 + B 5 + C 4 + D 4 + E 4: log redaction/scrubbing, EMF JSON, template IAM/Retain/timeout audit, SQL schema completeness) |
| Frontend build (`npm --prefix frontend run build`) | **Locally verified** | `tsc -b` + `vite build` pass (`109 modules`, `291.17 kB`) |
| Legacy Phase 1–6 check (`npm run build:check`) | **Locally verified** | `tsc --noEmit` exit code `0` |
| `sam validate --lint` (3 templates) & `sam build --template-file template.yaml` | **Locally verified** | Cả 3 templates valid; `.aws-sam/build` đóng gói `CommonLayer` + toàn bộ 25 functions |
| Live AWS integration, CloudWatch Dashboard/Alarms, Aurora `0 ACU` & WebSocket latency | **Planned** | Chưa deploy lên AWS (`ap-southeast-2`); **không khẳng định production-ready chỉ từ local tests** |


---

## 14. Post-Audit Remediation & Final Verification

> **Trạng thái:** **READY WITH CONDITIONS** (toàn bộ 7 technical/IaC findings đã được khắc phục và xác minh cục bộ + read-only AWS CLI; live AWS integration vẫn chờ phê duyệt deploy).

### 14.1. Read-Only AWS Account & Engine Verification (`ap-southeast-2`, Account `963348789774`)
- `aws sts get-caller-identity` → Account `963348789774` (`arn:aws:iam::963348789774:user/lambda-project-cli`).
- `aws lambda get-account-settings` → `ConcurrentExecutions: 400`, `UnreservedConcurrentExecutions: 400`, `FunctionCount: 25`.
- `aws rds describe-db-engine-versions --engine aurora-postgresql` → xác nhận các bản standard 16.x hỗ trợ `MinCapacity: 0.0` gồm `16.8`, `16.9`, `16.10`, `16.11`, `16.13`, `16.14`, `16.15` (chọn `Default: '16.15'`).

### 14.2. Các bản sửa lỗi & Kết quả kiểm chứng
- **CRITICAL-1 & 2 (`template-database.yaml`):** Chuyển `AuroraCluster` sang `ManageMasterUserPassword: true` (`MasterUsername: shm_admin`, export `MasterUserSecret.SecretArn`), loại bỏ race condition `DependsOn` và hardcoded `dev`; khóa `AuroraEngineVersion` mặc định `'16.15'`.
- **HIGH-1 (`incidentApi.ts`, `healthCheckWorker.ts`, `003_phase_c_incidents_notifications.sql`):** Kiểm tra ownership của `serviceId` và `monitorIds` trong transaction trước khi tạo manual incident (`400` nếu khác workspace) và bổ sung composite FK `(workspace_id, monitor_id)` trên `incident_monitors`.
- **MEDIUM-1 & 2 (`template.yaml`, `invitationHandler.ts`, `emailSender.ts`):** Giảm `PG_POOL_MAX: '1'` cho sync HTTP/WS/singleton Lambdas và giới hạn `ReservedConcurrentExecutions` trên đủ 23 VPC Lambdas (tổng tối đa `79` connections; `60/400` reserved concurrency). Nối `SesBounceTopic` + `SesBounceQueuePolicy` + `SesBounceSubscription` + `SesConfigurationSet` (`BounceAndComplaintToSns`).
- **MEDIUM-3 & LOW-1 (`android/`, `reliabilityExporter.ts`):** Tạo Gradle 8.9 wrapper trong `android/`, chạy `android\gradlew.bat -p android test` **BUILD SUCCESSFUL**; format `checked_at` sang ISO-8601 trong CSV/XLSX.
- **Verification Suite:**
  - `npm --prefix backend test` → **20/20 PASS** (bao gồm regression tests cho `HIGH-1`, `LOW-1`, `CRITICAL-1`, `MEDIUM-2`).
  - `npm --prefix frontend run build` → **PASS** (`109 modules`).
  - `npm run build:check` → **PASS** (Legacy `src/`).
  - `sam validate --lint` (3 templates) & `sam build --template-file template.yaml` → **Build Succeeded** (`CommonLayer` + 25 functions).
  - `android\gradlew.bat -p android test` → **BUILD SUCCESSFUL** (`:app:testDebugUnitTest`, `:app:testReleaseUnitTest`).
