# SA Bank Account

Backend quản lý tài khoản và giao dịch ngân hàng nội bộ bằng NestJS, Prisma và PostgreSQL. Dự án Pha 2 của môn Kiến trúc Phần mềm cải tiến [bản gốc `c347c92`](https://github.com/HUY-TD16/SA_BankAccount/commit/c347c921d77ba533cfacd8e180feccef720be013), tập trung vào hiệu năng khi có tải đồng thời và tính toàn vẹn của giao dịch.

[Những gì đã cải tiến](#những-gì-đã-cải-tiến) · [Kết quả đo](#kết-quả-đo-trước-và-sau) · [Chạy dự án](#chạy-dự-án) · [Báo cáo Pha 2](https://docs.google.com/document/d/1oGdHwgdvea1Dhz_RyBJ7GONP5cdITuvUvl0yOa3UH_o/edit?tab=t.0#heading=h.on2fhpgp1x70)

## Những gì đã cải tiến

| Phần cải tiến | Thay đổi và lý do |
| --- | --- |
| **Ghi chuyển khoản** | Bản mặc định gộp cập nhật hai số dư, bản ghi chuyển khoản và hai bút toán vào một câu SQL sau khi khóa tài khoản. Cách này giảm số lượt trao đổi với PostgreSQL trong cùng transaction. |
| **Gửi lại yêu cầu và xử lý xung đột** | Nạp và rút tiền hỗ trợ `Idempotency-Key` theo tài khoản. Chuyển khoản giữ khóa chống trùng của bản gốc và bổ sung kiểm tra nội dung gửi lại. Tầng truy cập dữ liệu thử lại tối đa một lần khi lỗi cho thấy transaction đã rollback. |
| **Hàng đợi chuyển khoản** | Có thể giới hạn số giao dịch đang xử lý toàn hệ thống hoặc theo tài khoản. Chế độ theo tài khoản giữ thứ tự cho các giao dịch chạm cùng tài khoản và cho phép các cặp độc lập chạy song song. |
| **Lịch sử giao dịch** | Thêm API phân trang theo cursor để đọc tiếp từ vị trí đã biết bằng chỉ mục. API phân trang theo số trang vẫn phục vụ client cũ. |
| **Đo tải và vận hành** | Bổ sung thống kê theo từng bước của transaction, benchmark có đối soát số dư và bút toán, cùng GitHub Actions chạy migration, kiểm thử, audit thư viện runtime và Docker smoke test. |

Ứng dụng nhận cấu hình cách ghi qua `TRANSFER_COMPACT_WRITE=on|off` (mặc định `on`) và bật hàng đợi bằng `TRANSFER_ADMISSION=global|account` (mặc định `off`). Khi hàng đợi đầy hoặc chờ quá hạn, API trả HTTP 503 với mã `TRANSFER_OVERLOADED`. Nếu dùng Compose, truyền các biến này vào môi trường của service `app`.

## Kết quả đo trước và sau

Bảng so sánh bản gốc `c347c92` với bản cải tiến `eb1bd2f` ở cấu hình mặc định. Hai bản chạy trong cùng phiên Kaggle CPU với cùng Node.js, PostgreSQL, bộ phụ thuộc và lược đồ thử nghiệm. Mỗi kịch bản có 3 lượt × 10 giây. Số liệu là trung vị theo lượt và p95 chỉ tính phản hồi chuyển khoản thành công (HTTP 201). [Dữ liệu đo trực tiếp với bản gốc](https://www.kaggle.com/code/flowboat/sa-bankaccount-phase-2-submission-cpu/output?scriptVersionId=381560211)

| Tải chuyển khoản | Giao dịch thành công/giây, trước → sau | p95 (ms), trước → sau |
| --- | ---: | ---: |
| 10 client cùng một cặp | 61,59 → 117,12 (+90,2%) | 296,10 → 213,70 (−27,8%) |
| 50 client cùng một cặp | 62,30 → 111,98 (+79,7%) | 880,61 → 495,61 (−43,7%) |
| 10 client chia trên 10 cặp | 145,98 → 262,35 (+79,7%) | 89,26 → 51,62 (−42,2%) |
| 50 client chia trên 10 cặp | 143,41 → 259,20 (+80,7%) | 422,94 → 236,13 (−44,2%) |

- **Đánh đổi khi bật hàng đợi theo tài khoản.** Ở tải 50 client cùng cặp, số phiên PostgreSQL chờ khóa trung bình tại mỗi mẫu giảm từ 8,52 xuống 0, còn thông lượng giảm từ 111,98 xuống 98,42 giao dịch/giây so với cấu hình mặc định.
- **Đọc trang sâu.** Trong lần đo riêng trên bản tham chiếu `bf78c1e`, p95 giảm từ 542,50 xuống 15,27 ms khi đọc cùng 20 giao dịch ở vị trí sâu trong lịch sử 300.000 bản ghi với cursor đã biết. [Báo cáo phép đo lịch sử](https://github.com/FlowBoat123/SA_BankAccount/blob/ae0934c7a2eec08fa786416203f1bddfb07553db/docs/performance/phase2-final/REPORT.md)
- **Kiểm chứng mã nộp.** Lần chạy Kaggle của `f9567f9` dùng Bước 02 làm mốc và đối soát đạt cả 36 lượt đo. Commit merge `6062cd5` có cùng cây mã với `f9567f9`. CI trên `main` chạy thành công 391 kiểm thử, 10 kiểm tra Swagger, audit runtime và Docker smoke test. [Kaggle của mã nộp](https://www.kaggle.com/code/flowboat/sa-bankaccount-phase-2-submission-cpu/output?scriptVersionId=381560756) · [CI trên main](https://github.com/FlowBoat123/SA_BankAccount/actions/runs/48925038869)

## Kiến trúc

Ứng dụng là một **modular monolith** với ba module `identity`, `accounts` và `money-movement`. Controller chuyển yêu cầu vào use case. Use case gọi các port lưu trữ hoặc Unit of Work, còn Prisma adapter thực hiện thao tác PostgreSQL.

```mermaid
flowchart LR
    HTTP[HTTP và Swagger] --> UC[Application use cases]
    UC --> Domain[Domain và Money]
    UC --> Ports[Repository ports và Unit of Work]
    Prisma[Prisma adapters] -. hiện thực .-> Ports
    Prisma --> PG[(PostgreSQL)]
```

Chuyển khoản khóa các tài khoản theo thứ tự ổn định và ghi thay đổi trong một transaction. API truyền số tiền VND dưới dạng chuỗi số nguyên, nghiệp vụ dùng `bigint`, còn PostgreSQL lưu `DECIMAL(18, 0)`. Xem [kiến trúc phân tầng](docs/project-guide/01-architecture.md), [thiết kế cơ sở dữ liệu](docs/project-guide/02-database.md) và [các tình huống đồng thời](docs/project-guide/08-problem-scenarios.md).

## Chạy dự án

Cần Git và Docker Compose v2. Ví dụ dưới đây dùng PowerShell và chạy trên bản fork đã tích hợp Pha 2.

```powershell
git clone https://github.com/FlowBoat123/SA_BankAccount.git
cd SA_BankAccount
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
$env:NODE_ENV = 'development'
docker compose up --build -d
```

Compose chờ PostgreSQL sẵn sàng và áp dụng migration trước khi khởi động API. Với `NODE_ENV=development` và `APP_PORT=3000`, mở Swagger tại [localhost:3000/api/docs](http://localhost:3000/api/docs). Đăng ký, đăng nhập và dùng access token để gọi API bảo vệ. Dừng bằng `docker compose down`.

## API chính

Các đường dẫn dưới đây bắt đầu bằng `/api/v1`. Ngoài đăng ký và đăng nhập, các endpoint yêu cầu `Authorization: Bearer <access_token>`.

| Phương thức và đường dẫn | Hành vi |
| --- | --- |
| `POST /auth/register`, `POST /auth/login` | Đăng ký và lấy access token. |
| `POST /accounts`, `GET /accounts`, `GET /accounts/{accountId}`, `DELETE /accounts/{accountId}` | Mở, liệt kê, xem và đóng tài khoản khi số dư bằng 0. |
| `POST /accounts/{accountId}/transactions` | Nạp hoặc rút tiền. Có thể gửi `Idempotency-Key` để phát lại yêu cầu. |
| `POST /transfers` | Chuyển khoản. Bắt buộc gửi `Idempotency-Key`. |
| `GET /accounts/{accountId}/transactions` | Xem lịch sử theo số trang. |
| `GET /accounts/{accountId}/transactions/feed` | Xem lịch sử theo cursor. Dùng `nextCursor` cho trang tiếp theo và giữ nguyên bộ lọc. |

Yêu cầu ghi có khóa idempotency trả HTTP 201 khi ghi mới, HTTP 200 khi phát lại cùng nội dung và HTTP 409 khi dùng lại khóa với nội dung khác. Xem [đặc tả REST API](docs/project-guide/03-api.md) và [quy tắc nghiệp vụ](docs/project-guide/04-business-rules.md).

## Kiểm thử và tái lập phép đo

Dùng Node.js 24 và đặt `DATABASE_URL` trỏ tới một cơ sở dữ liệu PostgreSQL dành riêng cho kiểm thử có tên kết thúc bằng `_test`.

```sh
npm ci
npm run phase2:verify
```

Lệnh trên chạy migration, xác nhận lược đồ, build, unit test, integration test, HTTP E2E và Swagger. Xem [cách chạy benchmark chuyển khoản](docs/performance/phase2/transfer-benchmark.md), [hướng dẫn kiểm thử](docs/project-guide/06-testing.md) và [báo cáo đo tải của bản gốc](docs/performance/phase1-load-test.md).
