# SA Bank Account

Backend quản lý tài khoản và giao dịch ngân hàng nội bộ bằng **NestJS 12**, **Prisma 7** và **PostgreSQL**. Dự án Pha 2 của môn Kiến trúc Phần mềm cải tiến [bản gốc `c347c92`](https://github.com/HUY-TD16/SA_BankAccount/commit/c347c921d77ba533cfacd8e180feccef720be013), tập trung giúp hệ thống **chuyển khoản nhanh hơn khi nhiều người gọi cùng lúc**, **an toàn hơn khi mất mạng/gửi lại**, **chủ động chống quá tải** và **đọc lịch sử giao dịch sâu mượt hơn**.

[Giới thiệu](#giới-thiệu-hệ-thống) · [Vấn đề cũ](#vấn-đề-của-hệ-thống-cũ) · [Cải tiến Pha 2](#những-cải-tiến-đã-thực-hiện) · [Kết quả đo](#kết-quả-cải-tiến) · [Chạy dự án](#chạy-dự-án) · [API chính](#api-chính) · [Tái lập kiểm thử & đo tải](#kiểm-thử-và-tái-lập-phép-đo) · [Báo cáo Pha 2](https://docs.google.com/document/d/1oGdHwgdvea1Dhz_RyBJ7GONP5cdITuvUvl0yOa3UH_o/edit?tab=t.0#heading=h.on2fhpgp1x70)

## Giới thiệu hệ thống

Hệ thống mô phỏng ngân hàng nội bộ theo đơn vị **VND** với 8 nghiệp vụ chính: đăng ký, đăng nhập (JWT/Bcrypt), mở tài khoản (`PAYMENT` / `SAVINGS`), xem tài khoản, nạp/rút tiền, xem lịch sử giao dịch, đóng tài khoản khi số dư bằng 0 và chuyển khoản nội bộ.

Ứng dụng được xây theo kiến trúc **modular monolith** gồm ba module nghiệp vụ `identity`, `accounts` và `money-movement`, tách rõ tầng nghiệp vụ với tầng truy cập dữ liệu qua interface (Port) và Prisma Adapter:

```mermaid
flowchart LR
    Client["Client / Swagger"] --> Guard["Kiểm tra JWT & dữ liệu đầu vào"]
    Guard -->|"POST /transfers"| Adm["Hàng đợi chuyển khoản (tùy chọn)"]
    Guard -->|"Các API khác"| UC["Use Case & quy tắc nghiệp vụ"]
    Adm --> UC
    UC -->|"qua Port interface"| Prisma["Prisma Adapter"]
    Prisma --> PG[("PostgreSQL")]
```

- **Không sai số tiền tệ:** số tiền VND luôn đi qua chuỗi số nguyên → `bigint` → `DECIMAL(18, 0)` trong PostgreSQL (không dùng số thực).
- **Bảo mật và an toàn dữ liệu:** mật khẩu băm bằng Bcrypt (cost 12, có hash giả chống dò email theo thời gian); chặn trường dữ liệu lạ ngay ở tầng vào; xem/thao tác tài khoản người khác trả `404` để không lộ sự tồn tại tài khoản; PostgreSQL áp thêm khóa ngoại, unique index và 9 CHECK constraint.
- **Lưu ý tài liệu:** các hướng dẫn trong `docs/project-guide/` ([kiến trúc](docs/project-guide/01-architecture.md), [database](docs/project-guide/02-database.md), [API](docs/project-guide/03-api.md), [nghiệp vụ](docs/project-guide/04-business-rules.md), [tình huống đồng thời](docs/project-guide/08-problem-scenarios.md)) phản ánh nền tảng từ Pha 1; các thay đổi mới của Pha 2 được mô tả trong README này và mã nguồn `src/`.

## Vấn đề của hệ thống cũ

Bản gốc [`c347c92`](https://github.com/HUY-TD16/SA_BankAccount/commit/c347c921d77ba533cfacd8e180feccef720be013) đã đảm bảo đúng đắn cơ bản (không rút âm tiền, khóa theo thứ tự ID để không deadlock, có `Idempotency-Key` cho chuyển khoản), nhưng gặp 5 điểm yếu khi chạy thực tế:

| Vấn đề | Chuyện gì xảy ra ở bản cũ? | Hậu quả |
| --- | --- | --- |
| **Chuyển khoản giữ khóa quá lâu** | Một lần chuyển tiền gửi tới **9 câu SQL riêng lẻ** cho PostgreSQL trong cùng một transaction. | Đang giữ khóa tài khoản mà vẫn phải đi–về nhiều lượt → người sau đứng chờ lâu hơn, thông lượng thấp. |
| **Chống gửi trùng chưa kín** | Chuyển khoản trùng khóa không kiểm tra lại nội dung (số tiền, người nhận, ghi chú). Nạp và rút tiền chưa có khóa chống trùng. | Dùng lại khóa cũ với nội dung khác có thể âm thầm trả giao dịch cũ; mất mạng rồi gửi lại lệnh nạp/rút dễ bị cộng/trừ hai lần. |
| **Không tự thử lại khi DB hủy lệnh an toàn** | Gặp xung đột ghi, deadlock hoặc transaction hết hạn là trả lỗi thẳng cho người dùng. | Trải nghiệm kém dù database chắc chắn chưa ghi gì. |
| **Không chặn tải trước database** | Tất cả yêu cầu chuyển khoản lao thẳng vào PostgreSQL. | Nhiều người dồn vào cùng một tài khoản sẽ chiếm hết kết nối DB chỉ để ngồi chờ khóa dòng. |
| **Đọc lịch sử trang sâu rất chậm** | Phân trang theo kiểu `OFFSET` kết hợp đếm tổng số dòng `COUNT(*)`. | Muốn xem trang sâu trong lịch sử 300.000 dòng, DB phải quét bỏ hàng trăm nghìn dòng đầu trước khi trả về 20 dòng. |

## Những cải tiến đã thực hiện

### 1. Rút gọn chuyển khoản từ 9 xuống còn 4 câu SQL

- **Trước đây:** khi chuyển tiền, ứng dụng phải qua lại với PostgreSQL 9 lần: tìm người nhận (1), khóa nguồn (1), khóa đích (1), kiểm tra khóa chống trùng (1), trừ nguồn (1), cộng đích (1), lưu lệnh chuyển (1), ghi bút toán trừ (1), ghi bút toán cộng (1). Trong lúc đó các lệnh khác chạm cùng tài khoản phải đứng chờ.
- **Thay đổi:** khóa cả hai tài khoản trong **1 câu SQL** (sắp xếp ID tăng dần để không bao giờ deadlock), sau đó gộp toàn bộ 5 thao tác ghi (cập nhật 2 số dư, tạo bản ghi chuyển khoản và 2 bút toán đối ứng) vào **1 câu SQL duy nhất**.

| Phiên bản | Số câu SQL trong transaction *(chưa tính `BEGIN`/`COMMIT`)* | Cách thực hiện |
| --- | ---: | :--- |
| **Pha 1 gốc** (`c347c92`) | **9** | Khóa từng dòng, cập nhật từng số dư, ghi từng bút toán riêng lẻ. |
| **Bước 02** (`20489c2`) | **7** | Gộp cập nhật 2 số dư và gộp ghi 2 bút toán thành ghi theo lô. |
| **Bước 06** (`27dd6e7`) | **6** | Gộp 2 lần khóa tài khoản thành 1 câu `ORDER BY id ASC FOR UPDATE`. |
| **Bản nộp Pha 2** | **4** | Gộp cả 3 bước ghi còn lại vào **1 câu CTE SQL duy nhất**. |

- **Vì sao hiệu quả:** giảm hơn một nửa số lượt trao đổi trong lúc đang giữ khóa, giúp các giao dịch tiếp theo được vào sớm hơn nhiều. Mọi thay đổi vẫn nằm chung trong một transaction nên sai ở bất kỳ bước nào đều rollback hết. Có thể bật/tắt bằng `TRANSFER_COMPACT_WRITE=on|off` (mặc định `on`).

### 2. Chống gửi trùng chặt hơn & thử lại an toàn khi DB hủy lệnh

- **Chuyển khoản (`POST /transfers`):** khi gặp lại cùng `Idempotency-Key`, hệ thống kiểm tra quyền sở hữu trước rồi so khớp đúng **người nhận, số tiền và nội dung ghi chú**. Giống hệt thì trả lại kết quả cũ (`200 OK`, kể cả khi tài khoản đã đóng sau đó); khác dù chỉ một trường thì chặn lại (`409 IDEMPOTENCY_KEY_REUSED`).
- **Nạp và rút tiền (`POST /accounts/{accountId}/transactions`):** cho phép gửi thêm header `Idempotency-Key` tùy chọn (16–128 ký tự). Lỡ rớt mạng gửi lại cùng khóa và nội dung sẽ không bị cộng/trừ hai lần. Không gửi khóa thì giữ nguyên hành vi cũ.
- **Tự thử lại có kiểm soát:** chỉ thử lại tối đa **1 lần** (nghỉ ngẫu nhiên 10–40 ms) đối với đúng hai lỗi mà database chứng minh chắc chắn **chưa ghi gì** (xung đột ghi/deadlock `P2034` và `P2028 expired transaction`). Lỗi mạng hoặc timeout không rõ kết quả thì tuyệt đối không thử lại để tránh chuyển tiền hai lần. Hết lượt trả `503 TRANSACTION_BUSY`.

### 3. Hàng đợi ngoài cửa trước khi chạm PostgreSQL

Hãy hình dung **kết nối PostgreSQL** giống số ghế ngồi trong phòng giao dịch (có hạn), còn **hàng đợi** nằm ngoài cửa trong bộ nhớ ứng dụng (không tốn ghế DB):

- **Trước đây (`off`):** 50 người cùng chuyển trên một cặp tài khoản đều lao hết vào chiếm ghế DB, nhưng thực chất chỉ có 1 người giao dịch — những người còn lại ngồi ôm ghế chờ khóa dòng.
- **Thay đổi (`TRANSFER_ADMISSION=global|account`, mặc định `off`):** chỉ cho tối đa `8` giao dịch chạy trong DB cùng lúc (`TRANSFER_ACTIVE_LIMIT=8`). Người dư đứng chờ ở hàng đợi ngoài cửa (tối đa `128` người, chờ quá `3` giây hoặc đầy hàng thì báo `503 TRANSFER_OVERLOADED` để client gửi lại đúng `Idempotency-Key` cũ). Ai ngắt kết nối khi đang chờ sẽ tự nhường chỗ ngay.
  - **`global`:** xếp một hàng chung ai đến trước vào trước.
  - **`account`:** gắn nhãn theo tài khoản nguồn và số tài khoản nhận — người chạm cùng tài khoản phải xếp sau nhau, nhưng **người chuyển trên cặp tài khoản hoàn toàn khác được đi vượt lên chạy ngay**.
- **Vì sao mặc định vẫn để `off`?** Vì khi 50 client dồn đúng 1 cặp tài khoản, bật `account` giữ PostgreSQL sạch hẳn (0 phiên chờ khóa) nhưng thêm một nhịp bàn giao qua lại giữa app và DB nên thông lượng giảm nhẹ (xem bảng kết quả bên dưới).

### 4. Đọc lịch sử theo dấu trang (`cursor`) thay vì đếm bỏ từ đầu

- **Trước đây (`OFFSET` + `COUNT`):** muốn xem trang 12.000, mỗi lần database lại phải lật từ trang 1 đếm bỏ 240.000 dòng rồi mới lấy 20 dòng — lại còn đếm thêm tổng số dòng của cả lịch sử. Nếu đúng lúc đó có giao dịch mới chèn lên đầu, sang trang sau còn dễ bị lặp dòng.
- **Thay đổi (`GET /api/v1/accounts/{accountId}/transactions/feed`):** giống như **kẹp một chiếc đánh dấu trang (`nextCursor`)** vào dòng cuối vừa đọc; lần sau database nhảy thẳng bằng chỉ mục tới ngay sau dòng đó lấy 21 dòng (dư 1 dòng chỉ để biết còn trang sau hay không, khỏi phải chạy `COUNT(*)`).
- **Giữ độ chính xác thời gian:** mốc thời gian của dấu trang được tra trực tiếp trong PostgreSQL để không bị làm tròn mất phần microsecond khi đi qua JavaScript `Date`. Đồng thời kiểm tra dấu trang có đúng tài khoản và bộ lọc hiện tại không; API cũ vẫn giữ nguyên cho client cũ.

### 5. Đo lường công bằng, đối soát tiền & CI tự động

- **Đo đúng & công bằng:** dựng bản cũ và bản mới trên cùng một máy với cùng thư viện và Node.js, làm nóng máy trước khi đo, tạo dữ liệu mới cho mỗi lượt và đảo thứ tự chạy giữa các vòng. Số liệu chính chỉ tính giao dịch thành công (HTTP 201) để lỗi trả nhanh không làm số liệu đẹp giả tạo.
- **Nhanh nhưng không được sai tiền:** sau **mỗi lượt đo chuyển khoản**, script tự kiểm tra mọi giao dịch đã báo thành công đều có trong DB, mỗi lệnh có đủ 2 bút toán trừ/cộng, và **cả 20/20 số dư khớp sổ cái tuyệt đối**.
- **Tự động kiểm tra trên GitHub Actions:** mỗi lần push đều tự chạy migration, kiểm tra lệch schema, build, unit/integration/HTTP E2E, kiểm tra Swagger, chạy thử benchmark đối soát, quét lỗ hổng thư viện runtime và chạy smoke test Docker image.

## Kết quả cải tiến

### 1. Hiệu năng chuyển khoản (trực tiếp bản gốc `c347c92` → bản cải tiến `eb1bd2f`)

Chạy trên cùng phiên Kaggle CPU với cùng Node.js, PostgreSQL, bộ phụ thuộc và lược đồ thử nghiệm ở cấu hình mặc định (gộp SQL bật, hàng đợi tắt). Mỗi kịch bản chạy **3 vòng × 10 giây**, lấy trung vị; p95 chỉ tính phản hồi thành công (HTTP 201). [Dữ liệu đo trực tiếp trên Kaggle](https://www.kaggle.com/code/flowboat/sa-bankaccount-phase-2-submission-cpu/output?scriptVersionId=381560211)

| Kịch bản tải chuyển khoản | Giao dịch thành công/giây *(trước → sau)* | p95 *(trước → sau)* |
| :--- | ---: | ---: |
| 10 client cùng một cặp tài khoản | 61,59 → 117,12 (**+90,2%**) | 296,10 → 213,70 ms (**−27,8%**) |
| 50 client cùng một cặp tài khoản | 62,30 → 111,98 (**+79,7%**) | 880,61 → 495,61 ms (**−43,7%**) |
| 10 client chia đều trên 10 cặp | 145,98 → 262,35 (**+79,7%**) | 89,26 → 51,62 ms (**−42,2%**) |
| 50 client chia đều trên 10 cặp | 143,41 → 259,20 (**+80,7%**) | 422,94 → 236,13 ms (**−44,2%**) |

- **Đánh đổi khi bật hàng đợi theo tài khoản (`TRANSFER_ADMISSION=account`):** ở tải 50 client cùng 1 cặp, số phiên PostgreSQL chờ khóa trung bình giảm từ **8,52 xuống 0**, đổi lại thông lượng giảm từ **111,98 xuống 98,42** giao dịch/giây so với cấu hình mặc định.

### 2. Hiệu năng đọc lịch sử trang sâu (lịch sử 300.000 giao dịch)

Đo trong một **phiên Kaggle CPU riêng** (`c347c92` → `bf78c1e`, 3 vòng × 60 giây, 5 client đồng thời) ở trang sâu **80%**, kiểm tra cả hai API trả về **đúng cùng 20 ID giao dịch**. [Báo cáo chi tiết](https://github.com/FlowBoat123/SA_BankAccount/blob/ae0934c7a2eec08fa786416203f1bddfb07553db/docs/performance/phase2-final/REPORT.md) · [Kaggle phiên đã chạy](https://www.kaggle.com/code/flowboat/sa-bankaccount-phase-2-final-kaggle-cpu?scriptVersionId=370867334)

| Chỉ số HTTP *(độ sâu 80% trên 300.000 dòng)* | `OFFSET` cũ *(có `COUNT(*)`)* | `Cursor` mới *(đã biết cursor)* |
| :--- | ---: | ---: |
| Độ trễ trung vị (p50) | 437,51 ms | **9,86 ms** (**−97,75%**) |
| Độ trễ p95 *(tính cả phản hồi lỗi)* | 542,50 ms | **15,27 ms** (**−97,19%**) |
| Độ trễ p99 | 612,36 ms | **23,08 ms** (**−96,23%**) |
| Thông lượng thành công | 11,35 req/giây | **472,53 req/giây** (**gấp ~41,6 lần**) |

Để tách riêng tác động của `OFFSET` và `COUNT(*)`, `EXPLAIN (ANALYZE, BUFFERS)` của hai câu truy vấn **không chứa `COUNT(*)`** trong cùng phiên đo cho thấy:

| Chỉ số thuần SQL *(không `COUNT(*)`)* | `OFFSET 240000 LIMIT 20` | `Cursor LIMIT 21` |
| :--- | ---: | ---: |
| Số dòng phải duyệt | 240.020 dòng | **21 dòng** *(+1 dòng tìm cursor)* |
| Số trang 8 KiB chạm tới *(đều nằm trong RAM)* | 10.222 trang (~80 MiB) | **9 trang** nhánh chính + **4 trang** tìm cursor *(≤ ~104 KiB)* |
| Thời gian thực thi thuần SQL | 64,711 ms | **0,091 ms** |

*Lưu ý minh bạch:* phép đo HTTP bắt đầu khi đã có sẵn cursor (phù hợp thao tác cuộn xem tiếp, không tính việc nhảy từ trang 1 tới trang 12.000); số HTTP phản ánh lợi ích gộp của việc bỏ cả `OFFSET` lẫn `COUNT(*)`, còn bảng `EXPLAIN` bên trên so thuần hai truy vấn không có `COUNT(*)`.

### 3. Kiểm chứng mã nộp & CI

- Lần chạy Kaggle của `f9567f9` dùng Bước 02 làm mốc đối soát đạt **36/36 lượt đo**; commit merge `6062cd5` có cùng cây mã với `f9567f9`. [Kaggle của mã nộp](https://www.kaggle.com/code/flowboat/sa-bankaccount-phase-2-submission-cpu/output?scriptVersionId=381560756)
- CI trên `main` đạt **391 kiểm thử**, **10 kiểm tra Swagger**, audit thư viện runtime và Docker smoke test. [CI run `48925038869`](https://github.com/FlowBoat123/SA_BankAccount/actions/runs/48925038869) *(ngày `21/12/2026`, `main` được vá thêm `semver 7.8.6` cho `jsonwebtoken` để xử lý cảnh báo `GHSA-rfgr-cjwv-66j6`, xem [CI run `50814566660`](https://github.com/FlowBoat123/SA_BankAccount/actions/runs/50814566660))*.

## Chạy dự án

Cần Git và Docker Compose v2. Ví dụ dưới đây dùng PowerShell trên bản fork đã tích hợp Pha 2.

```powershell
git clone https://github.com/FlowBoat123/SA_BankAccount.git
cd SA_BankAccount
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
$env:NODE_ENV = 'development'
docker compose up --build -d
```

Compose chờ PostgreSQL sẵn sàng và áp dụng migration trước khi khởi động API. Với `NODE_ENV=development` và `APP_PORT=3000`, mở Swagger tại [localhost:3000/api/docs](http://localhost:3000/api/docs). Đăng ký, đăng nhập và dán access token (không kèm tiền tố `Bearer`) vào nút **Authorize**. Muốn thử các cờ Pha 2 (`TRANSFER_COMPACT_WRITE`, `TRANSFER_ADMISSION`…), truyền thêm vào `services.app.environment` trong `docker-compose.yml`. Dừng bằng `docker compose down`.

## API chính

Các đường dẫn dưới đây bắt đầu bằng `/api/v1`. Ngoài đăng ký và đăng nhập, các endpoint yêu cầu `Authorization: Bearer <access_token>`.

| Phương thức và đường dẫn | Hành vi |
| --- | --- |
| `POST /auth/register`, `POST /auth/login` | Đăng ký và lấy access token. |
| `POST /accounts`, `GET /accounts`, `GET /accounts/{accountId}`, `DELETE /accounts/{accountId}` | Mở, liệt kê, xem và đóng tài khoản khi số dư bằng 0. |
| `POST /accounts/{accountId}/transactions` | Nạp hoặc rút tiền. Có thể gửi `Idempotency-Key` để phát lại yêu cầu an toàn. |
| `POST /transfers` | Chuyển khoản. Bắt buộc gửi `Idempotency-Key`. |
| `GET /accounts/{accountId}/transactions` | Xem lịch sử theo số trang (`OFFSET` + `COUNT`). |
| `GET /accounts/{accountId}/transactions/feed` | Xem lịch sử theo dấu trang (`cursor`). Dùng `nextCursor` cho trang tiếp theo và giữ nguyên bộ lọc. |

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
