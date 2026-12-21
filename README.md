# SA Bank Account

Backend quản lý tài khoản và giao dịch ngân hàng nội bộ bằng **NestJS 12**, **Prisma 7** và **PostgreSQL**. Dự án Pha 2 của môn Kiến trúc Phần mềm cải tiến [bản gốc `c347c92`](https://github.com/HUY-TD16/SA_BankAccount/commit/c347c921d77ba533cfacd8e180feccef720be013), giữ nguyên tính đúng đắn dữ liệu tài chính đồng thời nâng cao hiệu năng dưới tải đồng thời, độ an toàn khi gửi lại yêu cầu, khả năng kiểm soát quá tải và tốc độ đọc lịch sử giao dịch sâu.

[Giới thiệu](#giới-thiệu-hệ-thống) · [Vấn đề cũ](#vấn-đề-của-hệ-thống-cũ) · [Cải tiến Pha 2](#những-cải-tiến-đã-thực-hiện) · [Kết quả đo](#kết-quả-cải-tiến) · [Chạy dự án](#chạy-dự-án) · [API chính](#api-chính) · [Tái lập kiểm thử & đo tải](#kiểm-thử-và-tái-lập-phép-đo) · [Báo cáo Pha 2](https://docs.google.com/document/d/1oGdHwgdvea1Dhz_RyBJ7GONP5cdITuvUvl0yOa3UH_o/edit?tab=t.0#heading=h.on2fhpgp1x70)

## Giới thiệu hệ thống

Hệ thống mô phỏng dịch vụ ngân hàng nội bộ theo đơn vị **VND** với 8 nghiệp vụ cốt lõi: đăng ký, đăng nhập (JWT/Bcrypt), mở tài khoản (`PAYMENT` / `SAVINGS`), xem tài khoản, nạp/rút tiền, xem lịch sử giao dịch, đóng tài khoản khi số dư bằng 0 và chuyển khoản nội bộ.

Ứng dụng được tổ chức theo kiến trúc **modular monolith** kết hợp **Clean / Hexagonal Architecture** gồm ba module nghiệp vụ `identity`, `accounts` và `money-movement`:

```mermaid
flowchart LR
    HTTP[HTTP và Swagger] --> Guard[AccessTokenGuard và DTO]
    Guard --> Adm["TransferAdmission (tùy chọn)"]
    Adm --> UC[Application use cases]
    UC --> Domain[Domain và Money bigint]
    UC --> Ports[Repository ports và Unit of Work]
    Prisma[Prisma adapters] -. hiện thực .-> Ports
    Prisma --> PG[(PostgreSQL)]
```

- **Độ chính xác tiền tệ:** API truyền số tiền VND dưới dạng chuỗi số nguyên, tầng domain xử lý bằng `Money` (`bigint`), còn PostgreSQL lưu `DECIMAL(18, 0)` để tránh sai số số thực.
- **Bảo mật và nhất quán nền tảng:** mật khẩu băm bằng Bcrypt (cost 12, có dummy hash chống dò email theo thời gian); `AccessTokenGuard` bảo vệ route toàn cục; `ValidationPipe` từ chối trường ngoài DTO; truy cập tài khoản người khác trả `404 ACCOUNT_NOT_FOUND`; PostgreSQL áp thêm khóa ngoại, unique index và 9 CHECK constraint.
- **Lưu ý tài liệu nền:** các tài liệu trong [kiến trúc phân tầng](docs/project-guide/01-architecture.md), [thiết kế cơ sở dữ liệu](docs/project-guide/02-database.md), [đặc tả REST API](docs/project-guide/03-api.md), [quy tắc nghiệp vụ](docs/project-guide/04-business-rules.md) và [các tình huống đồng thời](docs/project-guide/08-problem-scenarios.md) mô tả nền tảng từ Pha 1; các thay đổi hành vi mới của Pha 2 được phản ánh trực tiếp trong README này và mã nguồn `src/`.

## Vấn đề của hệ thống cũ

Bản gốc [`c347c92`](https://github.com/HUY-TD16/SA_BankAccount/commit/c347c921d77ba533cfacd8e180feccef720be013) đã đảm bảo được tính đúng đắn cơ bản (không âm tiền, khóa theo thứ tự ID tránh deadlock, có `Idempotency-Key` cho chuyển khoản), nhưng bộc lộ năm hạn chế khi chịu tải thực tế:

| Vấn đề | Biểu hiện ở bản gốc `c347c92` | Tác động |
| --- | --- | --- |
| **Giữ khóa dòng quá lâu khi chuyển khoản** | Một giao dịch chuyển khoản thực hiện 9 truy vấn SQL riêng lẻ (2 `FOR UPDATE`, 2 cập nhật số dư, 1 insert transfer, 2 insert bút toán, cùng 2 truy vấn đọc). | Mỗi lượt trao đổi với PostgreSQL kéo dài thời gian giữ khóa trên hai tài khoản, làm giảm thông lượng và tăng độ trễ chờ khóa ở cặp tài khoản nóng. |
| **Chống gửi trùng chưa chặt** | Chuyển khoản tìm lại theo `(source_account_id, idempotency_key)` nhưng không đối chiếu nội dung payload. Nạp và rút tiền mặt chưa hỗ trợ `Idempotency-Key`. | Dùng lại khóa chuyển khoản với dữ liệu khác có thể âm thầm trả giao dịch cũ; gửi lại yêu cầu nạp/rút sau lỗi mạng có nguy cơ cộng/trừ tiền hai lần. |
| **Không tự thử lại lỗi rollback chắc chắn** | `PrismaUnitOfWork` ném thẳng lỗi khi gặp xung đột ghi, deadlock hoặc transaction hết hạn. | Client nhận lỗi ngay cả khi database đảm bảo chưa commit gì. |
| **Thiếu kiểm soát quá tải trước DB** | Mọi yêu cầu chuyển khoản đi thẳng vào connection pool và transaction PostgreSQL. | Khi đồng thời cao trên cùng cặp tài khoản, nhiều kết nối bị chiếm chỉ để chờ khóa dòng, làm tăng áp lực lên pool và database. |
| **Đọc lịch sử trang sâu chậm** | `GET /accounts/{accountId}/transactions` dùng `OFFSET` và `COUNT(*)`. | Ở trang sâu của tài khoản có hàng trăm nghìn giao dịch, PostgreSQL phải quét và bỏ đi rất nhiều bản ghi trước khi trả 20 dòng. |

Ngoài ra, bản gốc chưa có bộ đo hiệu năng có đối soát số dư/sổ cái lặp lại được và chưa có pipeline CI kiểm tra trọn vẹn migration, kiểm thử và Docker image.

## Những cải tiến đã thực hiện

### 1. Gộp truy vấn trong transaction chuyển khoản (9 → 4 câu SQL)

Pha 2 rút gọn số lượt trao đổi với PostgreSQL trong cùng một transaction (chưa tính `BEGIN`/`COMMIT`) qua từng mốc:

| Phiên bản | Truy vấn trong transaction chuyển khoản | Tổng |
| --- | --- | ---: |
| **Pha 1 gốc** (`c347c92`) | `findByAccountNumber` (1) + `lockForUpdate` ×2 (2) + `findBySourceAndIdempotencyKey` (1) + `updateBalance` ×2 (2) + `transfers.create` (1) + `transactions.create` ×2 (2) | **9** |
| **Bước 02** (`20489c2`, batch write) | Giữ `lockForUpdate` ×2; gộp phần ghi thành `updateBalances` (1) + `transfers.create` (1) + `transactions.createMany` (1) | **7** |
| **Bước 06** (`27dd6e7`) | Gộp hai câu khóa thành `lockManyForUpdate` (1 câu `WHERE id IN (...) ORDER BY id ASC FOR UPDATE`) | **6** |
| **Bản nộp Pha 2** (compact write) | Giữ `lockManyForUpdate` (1) và gộp hai số dư, bản ghi transfer và hai bút toán vào **1 câu CTE SQL duy nhất** | **4** |

Cách ghi gộp chạy trong cùng transaction sau khi đã khóa tài khoản; mọi số tiền vẫn truyền dạng chuỗi cast `::numeric` và bất kỳ vi phạm constraint nào đều khiến toàn bộ câu lệnh bị từ chối và rollback. Cấu hình qua `TRANSFER_COMPACT_WRITE=on|off` (mặc định `on`).

### 2. Idempotency an toàn hơn và thử lại có điều kiện

- **Chuyển khoản (`POST /transfers`):** kiểm tra quyền sở hữu tài khoản nguồn trước, sau đó kiểm tra khóa `(source_account_id, idempotency_key)` kèm đối chiếu `destinationAccountId`, `amount` và `description`. Khớp hoàn toàn trả `200 OK` (kể cả khi tài khoản đã đóng sau giao dịch); sai khác trả `409 IDEMPOTENCY_KEY_REUSED`.
- **Nạp và rút tiền (`POST /accounts/{accountId}/transactions`):** bổ sung header `Idempotency-Key` tùy chọn (16–128 ký tự), lưu unique index `(account_id, idempotency_key)` dùng chung namespace cho cả nạp và rút. Khi không gửi khóa, hành vi giữ nguyên như Pha 1.
- **Retry giới hạn trong `PrismaUnitOfWork`:** thử lại tối đa **1 lần** (jitter 10–40 ms) chỉ với lỗi chứng minh transaction đã rollback (`P2034` write conflict/deadlock hoặc `P2028` có thông báo `expired transaction`). Không thử lại lỗi kết nối, commit mơ hồ hay lỗi nghiệp vụ/constraint để tránh chuyển tiền hai lần. Hết lượt trả `503 TRANSACTION_BUSY`.

### 3. Hàng đợi kiểm soát quá tải (`TransferAdmission`)

Bật qua `TRANSFER_ADMISSION=global|account` (mặc định `off`) với giới hạn `TRANSFER_ACTIVE_LIMIT=8`, `TRANSFER_QUEUE_LIMIT=128` và `TRANSFER_QUEUE_WAIT_MS=3000` **trước khi** xin kết nối DB:

- **`global`:** giới hạn số giao dịch đang chạy và xếp hàng FIFO trong tiến trình.
- **`account`:** xếp hàng theo cặp khóa `source:<sourceAccountId>` và `recipient:<destinationAccountNumber>` để giữ thứ tự các giao dịch chạm cùng tài khoản, đồng thời cho phép các cặp độc lập chạy song song. *(Chủ đích không đọc DB trước khi xếp hàng nên hai chiều A→B và B→A dùng khóa hàng đợi khác nhau; tính đúng đắn vẫn do row lock `ORDER BY id ASC FOR UPDATE` của PostgreSQL bảo đảm.)*
- Yêu cầu bị hủy kết nối khi đang xếp hàng sẽ nhường chỗ ngay; giao dịch đã bắt đầu chạy DB không bị ngắt giữa chừng. Khi hàng đợi đầy hoặc chờ quá hạn, API trả `503 TRANSFER_OVERLOADED`. Nếu dùng Docker Compose, truyền các biến môi trường này vào `services.app.environment`.

### 4. Phân trang lịch sử theo cursor (keyset)

Thêm endpoint `GET /api/v1/accounts/{accountId}/transactions/feed` tận dụng chỉ mục `(account_id, created_at DESC, id DESC)`:

- Bỏ `OFFSET` và `COUNT(*)`, lấy `limit + 1` dòng để xác định `hasMore` và `nextCursor`.
- Kiểm tra `from <= to` và xác thực `cursor` thuộc đúng tài khoản cùng bộ lọc hiện tại.
- Giải mốc `(created_at, id)` của cursor ngay **bên trong PostgreSQL** để giữ nguyên độ chính xác microsecond thay vì đi qua `Date` của JavaScript (chỉ có millisecond). Endpoint phân trang `OFFSET` cũ vẫn được giữ để tương thích ngược.

### 5. Telemetry, benchmark có đối soát và CI/CD

- **Telemetry:** ghi nhận bộ đếm và histogram bucket cố định cho từng chặng transaction (`transaction_start`, `account_lock_query`, `transfer_write`, `transfer_queue_wait`…) mà không lưu mẫu từng request.
- **Benchmark công bằng và tái lập:** dùng `git worktree` dựng riêng bản mốc cùng `node_modules` và `Node.js` (xác minh `provenance.json` theo SHA-256 `package-lock.json`), đảo thứ tự profile giữa các vòng, lấy mẫu `pg_stat_activity` mỗi 100 ms và **đối soát sau mọi lượt đo** (mọi HTTP 201 đều có trong `transfers`, mỗi transfer có đúng 2 bút toán đối ứng, số dư 20/20 tài khoản khớp sổ cái).
- **GitHub Actions CI:** tự động chạy trên PostgreSQL 15.19 và Node 24 gồm migration, kiểm tra lệch lược đồ, build, unit/integration/HTTP E2E, Swagger, chạy thử benchmark đối soát, `npm audit --omit=dev` và Docker smoke test.

## Kết quả cải tiến

### Chuyển khoản: so sánh trực tiếp bản gốc `c347c92` với bản cải tiến `eb1bd2f`

Hai bản chạy trong cùng phiên Kaggle CPU với cùng Node.js, PostgreSQL, bộ phụ thuộc và lược đồ thử nghiệm ở cấu hình mặc định (`TRANSFER_COMPACT_WRITE=on`, `TRANSFER_ADMISSION=off`). Mỗi kịch bản chạy 3 lượt × 10 giây; số liệu là trung vị theo lượt và p95 chỉ tính phản hồi thành công (HTTP 201) để tránh phản hồi từ chối nhanh làm đẹp giả tạo. [Dữ liệu đo trực tiếp với bản gốc](https://www.kaggle.com/code/flowboat/sa-bankaccount-phase-2-submission-cpu/output?scriptVersionId=381560211)

| Tải chuyển khoản | Giao dịch thành công/giây, trước → sau | p95 (ms), trước → sau |
| --- | ---: | ---: |
| 10 client cùng một cặp | 61,59 → 117,12 (**+90,2%**) | 296,10 → 213,70 (**−27,8%**) |
| 50 client cùng một cặp | 62,30 → 111,98 (**+79,7%**) | 880,61 → 495,61 (**−43,7%**) |
| 10 client chia trên 10 cặp | 145,98 → 262,35 (**+79,7%**) | 89,26 → 51,62 (**−42,2%**) |
| 50 client chia trên 10 cặp | 143,41 → 259,20 (**+80,7%**) | 422,94 → 236,13 (**−44,2%**) |

### Các phép đo bổ sung và kiểm chứng mã nộp

- **Đánh đổi khi bật hàng đợi theo tài khoản (`TRANSFER_ADMISSION=account`):** ở tải 50 client cùng cặp, số phiên PostgreSQL chờ khóa trung bình tại mỗi mẫu giảm từ **8,52 xuống 0**, còn thông lượng giảm từ **111,98 xuống 98,42** giao dịch/giây so với cấu hình mặc định (giới hạn áp dụng trên từng tiến trình API).
- **Đọc lịch sử trang sâu (phép đo riêng):** trên bản tham chiếu `bf78c1e` với lịch sử **300.000 bản ghi** và cursor đã biết, p95 giảm từ **542,50 xuống 15,27 ms (−97,19%)** khi đọc cùng 20 giao dịch ở trang sâu. *(Phép đo này không tính chi phí tìm cursor ban đầu; endpoint `OFFSET` cũ vẫn thực hiện thêm `COUNT(*)`.)* [Báo cáo phép đo lịch sử](https://github.com/FlowBoat123/SA_BankAccount/blob/ae0934c7a2eec08fa786416203f1bddfb07553db/docs/performance/phase2-final/REPORT.md)
- **Kiểm chứng mã nộp:** lần chạy Kaggle của `f9567f9` dùng Bước 02 làm mốc và đối soát đạt cả **36/36 lượt đo**. Commit merge `6062cd5` có cùng cây mã với `f9567f9`. CI trên `main` đạt **391 kiểm thử**, **10 kiểm tra Swagger**, audit runtime và Docker smoke test. [Kaggle của mã nộp](https://www.kaggle.com/code/flowboat/sa-bankaccount-phase-2-submission-cpu/output?scriptVersionId=381560756) · [CI trên main](https://github.com/FlowBoat123/SA_BankAccount/actions/runs/48925038869)

## Chạy dự án

Cần Git và Docker Compose v2. Ví dụ dưới đây dùng PowerShell và chạy trên bản fork đã tích hợp Pha 2.

```powershell
git clone https://github.com/FlowBoat123/SA_BankAccount.git
cd SA_BankAccount
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
$env:NODE_ENV = 'development'
docker compose up --build -d
```

Compose chờ PostgreSQL sẵn sàng và áp dụng migration trước khi khởi động API. Với `NODE_ENV=development` và `APP_PORT=3000`, mở Swagger tại [localhost:3000/api/docs](http://localhost:3000/api/docs). Đăng ký, đăng nhập và dán access token (không kèm tiền tố `Bearer`) vào nút **Authorize**. Dừng bằng `docker compose down`.

## API chính

Các đường dẫn dưới đây bắt đầu bằng `/api/v1`. Ngoài đăng ký và đăng nhập, các endpoint yêu cầu `Authorization: Bearer <access_token>`.

| Phương thức và đường dẫn | Hành vi |
| --- | --- |
| `POST /auth/register`, `POST /auth/login` | Đăng ký và lấy access token. |
| `POST /accounts`, `GET /accounts`, `GET /accounts/{accountId}`, `DELETE /accounts/{accountId}` | Mở, liệt kê, xem và đóng tài khoản khi số dư bằng 0. |
| `POST /accounts/{accountId}/transactions` | Nạp hoặc rút tiền. Có thể gửi `Idempotency-Key` để phát lại yêu cầu an toàn. |
| `POST /transfers` | Chuyển khoản. Bắt buộc gửi `Idempotency-Key`. |
| `GET /accounts/{accountId}/transactions` | Xem lịch sử theo số trang (`OFFSET` + `COUNT`). |
| `GET /accounts/{accountId}/transactions/feed` | Xem lịch sử theo cursor. Dùng `nextCursor` cho trang tiếp theo và giữ nguyên bộ lọc. |

Yêu cầu ghi có khóa idempotency trả HTTP `201` khi ghi mới, HTTP `200` khi phát lại cùng nội dung và HTTP `409 IDEMPOTENCY_KEY_REUSED` khi dùng lại khóa với nội dung khác.

## Kiểm thử và tái lập phép đo

Dùng Node.js 24 và đặt `DATABASE_URL` trỏ tới cơ sở dữ liệu PostgreSQL dành riêng cho kiểm thử có tên kết thúc bằng `_test`.

```sh
npm ci
npm run phase2:verify
```

Lệnh trên chạy 9 bước: sinh Prisma Client, migration, kiểm tra lệch lược đồ, build, alias, unit test, integration test, HTTP E2E và Swagger. Để chạy benchmark chuyển khoản (mặc định so với Bước 02 `20489c2`; đặt `PHASE2_FOLLOWUP_BASELINE_REF=c347c921d77ba533cfacd8e180feccef720be013` nếu muốn so trực tiếp với bản gốc Pha 1):

```sh
npm run phase2:transfer:baseline
npm run phase2:transfer
npm run phase2:transfer:report
```

Xem chi tiết tại [hướng dẫn benchmark chuyển khoản](docs/performance/phase2/transfer-benchmark.md), [hướng dẫn kiểm thử](docs/project-guide/06-testing.md) và [báo cáo đo tải bản gốc](docs/performance/phase1-load-test.md).
