# OTA-066 — Gia cố tranh chấp trạng thái (trễ / lặp / đảo thứ tự / khởi động lại)

Trạng thái: **fake provider/gateway, chưa đặt vé/thu tiền/xuất vé thật.**
Tiêu chí nghiệm thu: không hạ trạng thái đã xác thực bằng dữ liệu cũ,
không nhân đôi tác dụng. Tài liệu này ghi kết quả rà soát toàn bộ điểm
chuyển trạng thái (hold worker, retrieve, IPN thanh toán, hoàn tiền,
xuất vé, thông báo) và phần đã vá trong lượt này.

## Đã vá: hoàn tiền trong lúc đang xuất vé → vé trên tiền đã hoàn

Trước OTA-066, điều kiện funding chỉ kiểm tra lúc claim xuất vé
(giao dịch `PAID`, chưa hoàn đồng nào). Lệnh provider chạy ngoài lock,
nên trong lúc attempt `ISSUING`/`UNKNOWN` (đơn vẫn `HELD`), nhân viên
khác ghi hoàn toàn phần/một phần trên đúng giao dịch funding vẫn qua,
rồi completion đánh `TICKETED` + xếp email vé trên tiền đã hoàn.

Vá hai chiều, cả InMemoryStore lẫn PgStore (`apps/api/src/store.ts`):

1. `recordPaymentRefund`: từ chối (`422`) khi có attempt xuất vé
   `ISSUING`/`UNKNOWN`/`TICKETED` được funding bởi **chính giao dịch
   đó**. Hoàn một khoản thu trùng trên giao dịch khác vẫn được phép.
   Replay idempotent của khoản hoàn đã ghi trước đó không đổi.
   Pg đọc trong cùng order-row lock mà claim/completion dùng, nên
   không còn cửa sổ giữa kiểm tra và ghi.
2. `completeTicketing`: kiểm tra lại funding lúc hoàn tất (giao dịch
   còn `PAID` và tổng hoàn = 0) dưới cùng lock. Funding đã bị hoàn
   sau claim (đường ghi khác, dữ liệu cũ) → attempt đỗ `UNKNOWN` /
   `TICKETING_STATE_CONFLICT` cho hỗ trợ xử lý, không ghi chứng từ,
   không `TICKETED`, không email — provider có thể đã giữ vé nên
   không đánh `FAILED`.

Test hồi quy (`apps/api/test/ticketing.test.ts`, dữ liệu giả):
provider treo lệnh issue → hoàn toàn phần + một phần đều `422`,
resolve → `TICKETED` đúng một lần, một email; attempt `UNKNOWN` →
hoàn bị từ chối, reconcile vẫn xuất vé; funding bị hoàn sau claim →
completion đỗ `UNKNOWN`, đơn giữ `HELD`, không email/event vé.
Trước khi vá cả ba test đều fail (hoàn `201`, completion `TICKETED`).

## Đã rà soát, đang được bảo vệ (không phải khe hở)

- **IPN đảo thứ tự:** trạng thái cuối `PAID`/`FAILED`/`LATE_PAID`/
  `REFUNDED` chỉ trả `DUPLICATE` khi trùng kết quả + mã tham chiếu
  cổng, còn lại `CONFLICT`, không lật trạng thái; `EXPIRED` + PAID →
  `LATE_PAID`, + FAILED → từ chối không ghi. Pg có row lock + CAS +
  unique mã tham chiếu cổng.
- **Xuất vé hạ trạng thái:** `markUnknown` chỉ từ `ISSUING`,
  `markFailed` chỉ `ISSUING`/`UNKNOWN`, completion trên `TICKETED`
  là replay + dedupe email; một người khởi tạo duy nhất bằng order
  lock + partial unique index; hash chứng từ unique.
- **Hold đã commit:** command `DONE` không bao giờ là ứng viên xử lý
  lại; `UNKNOWN`/stale `DISPATCHING` chỉ tra cứu theo `client_ref`,
  không gửi lại Book; claim `FOR UPDATE SKIP LOCKED`; quét hết hạn
  khóa thanh toán bỏ qua attempt xuất vé `ISSUING`/`UNKNOWN`.
- **Retrieve tuần tự:** version guard `retrieve_version <
  sourceVersion`; REJECTED/PARTIAL không hạ `HELD`; một request
  `PENDING`/đơn bằng partial unique index.
- **Hoàn đồng thời:** order + transaction lock, trần lũy kế chính
  xác, replay theo idempotency key kể cả sau `REFUNDED`.
- **Quote/order:** `createOrder` lock quote + kiểm tra lại hạn/trạng
  thái + unique `quote_id`; `bookOrder` chỉ `DRAFT → PENDING`,
  command `UNIQUE(order_id)`.

## Đã vá tiếp (#124): retrieve đua với quét hết hạn

Retrieve đọc đơn không lock; trước #124 ba câu apply
(HELD/REJECTED/PARTIAL) không loại `EXPIRED`, nên quét hết hạn commit
`EXPIRED` giữa lúc đọc và lúc apply thì retrieve ghi đè thành
`HELD`/`REJECTED`/`PARTIAL` — hồi sinh đơn đã hết hạn kèm hạn giữ mới.
Vá: cả ba câu apply thêm `'EXPIRED'` vào danh sách trạng thái bị loại;
rowCount 0 đi đường `RACE`/STALE sẵn có, không ghi leg/reconciliation,
không cấp hạn mới. Test race (`apps/worker/test/worker.test.ts`, fake
DB lật `EXPIRED` ngay tại câu apply, guard đọc từ SQL thật): cả ba kết
quả provider fail trước vá, đạt sau vá. Chưa chạy Postgres thật/Docker
trong lượt vá này.

## Đã vá tiếp (#125): outbox hai pha — commit claim trước khi gửi lệnh ngoài

Trước #125 cả ba đường gửi ngoài (hold Book, email thông báo, OTP)
đều claim + gửi + ghi outcome trong một transaction: crash sau khi
gửi, trước COMMIT rollback về `PENDING` và lượt sau gửi lại — nhân
đôi tác dụng khi gắn provider/sender thật, và đường stale-claim
không tới được từ crash của chính code này.

Vá (`apps/worker/src/hold.ts`, `apps/worker/src/notify.ts`):

1. **Hold:** transaction 1 claim `PENDING` → commit `DISPATCHING` +
   attempts + payment lock; gọi provider ngoài transaction
   (`client_ref` là khóa idempotency); transaction 2 ghi outcome.
   Crash sau claim-commit để lại `DISPATCHING` bền vững → stale
   (>30s) reconcile theo `client_ref`, không bao giờ gửi lại Book.
2. **Thông báo:** transaction 1 claim (đến hạn `PENDING`, hoặc
   `SENDING` stale >60s) → commit `SENDING` + attempts; gửi ngoài
   transaction với `idempotencyKey = dedupe_key`; transaction 2 ghi
   `SENT`/retry/`FAILED` chỉ khi row còn `SENDING`. Crash sau gửi →
   reclaim stale gửi lại **cùng khóa**; hết lượt → `FAILED` không
   gửi thêm. Fake sender dedupe theo khóa như provider đúng chuẩn.
3. **OTP:** tương tự, khóa `otp:{outboxId}`; stale `SENDING` còn hạn
   gửi lại cùng mã/cùng khóa, hết hạn → `EXPIRED` không gửi.
   `order_lookup_otp_outbox.updated_at` (migration idempotent) là
   đồng hồ claim.
4. Restore drill quarantine thêm `SENDING` cho cả hai outbox.

Giới hạn thật: exactly-once phía email/OTP phụ thuộc provider thật
tôn trọng `idempotencyKey` (dedupe phía provider); không có thì
replay sau crash là at-least-once — vẫn hơn rollback-về-PENDING vì
khóa ổn định và attempts bị chặn. Chưa có provider/sender thật
(needs:external), chưa gửi email/OTP thật.

## Còn lại, đã tách issue follow-up #123 (chưa vá trong lượt này)

- Mở giao dịch thanh toán thứ hai sau khi đã `PAID` (đơn vẫn `HELD`)
  → thu tiền hai lần; hệ thống hiện chỉ phát hiện sau
  (`DUPLICATE_PAYMENT`). Cần chốt hành vi khi đã hoàn toàn phần /
  `LATE_PAID` trước khi chặn.
- Reconcile xuất vé trong lúc `ISSUING` với `NOT_ISSUED` cũ có thể
  mở lượt xuất vé thứ hai; chỉ mở với provider thật có stale read,
  contract hiện đòi `NOT_ISSUED` chỉ khi chắc chắn không in-flight.
