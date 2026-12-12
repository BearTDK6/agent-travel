# OTA-053 — Tạo giao dịch thanh toán (cổng giả, mặc định tắt)

Trạng thái: **chưa thu tiền thật.** Chưa có hợp đồng/sandbox cổng thanh
toán và PO chưa chốt phương án thu tiền (OTA-045, OTA-051), nên lượt này
chỉ dựng khung tạo giao dịch trên **cổng giả** để các lượt sau (OTA-054
IPN, OTA-055 truy vấn/hoàn) có đối tượng giao dịch mà kiểm chứng. Không
đặt vé thật, không thu tiền thật, không gọi cổng thật.

## Bật/tắt (fail closed)

- Mặc định **tắt**: `POST /api/v1/orders/:orderId/payment-transactions`
  trả `404 NOT_FOUND` y hệt đường dẫn không tồn tại (giữ hành vi
  OTA-045). Session + CSRF vẫn áp dụng trước như mọi POST (thiếu CSRF
  → `403 CSRF_FAILED`).
- Chỉ bật khi `PAYMENT_GATEWAY_MODE=fake` (đúng chuỗi `fake`; giá trị
  khác, kể cả `FAKE` hay tên nhà cung cấp tương lai, đều coi như tắt).
  Test inject qua option `paymentGatewayMode` của `createApp`.
- `NODE_ENV=production` + fake → **fail-fast lúc khởi động**
  (`resolvePaymentGatewayMode` trong `apps/api/src/payment-gateway.ts`,
  cùng mẫu `SESSION_SECRET` #110): cấu hình demo không bao giờ lọt vào
  production. Docker Compose chạy API với `NODE_ENV=production` và
  không truyền biến này, nên demo compose luôn tắt.
- Bật cổng giả **không** đổi guard OTA-045 hay cờ
  `SystemConfig.featureFlags.payment/ticketing`: `GET /system-config`
  vẫn ép hai cờ tắt khi chưa `PAYMENT_TICKETING_CAPABILITY=verified`,
  FE không quảng bá nút thanh toán.

## Endpoint

`POST /api/v1/orders/:orderId/payment-transactions` — session khách +
header `x-csrf-token` như các POST khác; sai session → `404` (không lộ
đơn của phiên khác). Body bị **bỏ qua hoàn toàn**: số tiền và tiền tệ
lấy từ snapshot phía server, client gửi `amount`/`amountVnd` khác cũng
không chi phối được giao dịch (cùng nguyên tắc OTA-028).

Điều kiện mở giao dịch (kiểm trong store, dưới khóa hàng đơn):

| Điều kiện | Không đạt |
|---|---|
| Đơn `HELD` | `422 PAYMENT_ORDER_NOT_HELD` |
| Không `paymentBlocked` (PARTIAL / đổi giờ bay OTA-043 / chênh giá OTA-044) | `422 PAYMENT_BLOCKED` |
| Có hạn thanh toán `payBy ?? holdUntil` | `422 PAYMENT_DEADLINE_MISSING` |
| Hạn còn hơn đệm an toàn 10 phút (`deadline - now > 10m`) | `422 PAYMENT_DEADLINE_TOO_CLOSE` |

Không đạt điều kiện nào thì **không tạo giao dịch**. Điều kiện cũng áp
dụng khi tái sử dụng: đơn bị chặn sau khi đã mở giao dịch sẽ không được
trả lại phiên thanh toán nữa.

Đã thu tiền (follow-up #123): còn tiền đã thu chưa hoàn hết (giao
dịch `PAID`/`LATE_PAID` kể cả đã hoàn một phần; tổng thu ròng =
`PAID`/`LATE_PAID`/`REFUNDED` trừ `payment_refunds` > 0) thì mở mới
**và** tái sử dụng phiên `OPEN` còn sống đều bị từ chối
`409 PAYMENT_ALREADY_COLLECTED`, không ghi gì (kể cả không quét
`OPEN` hết hạn — kiểm tra này đứng sau eligibility `422`, trước
quét/tái sử dụng/cờ `payment=false`). Đã hoàn toàn phần (tổng thu
ròng = 0, giao dịch `REFUNDED`) thì mở giao dịch mới như thường.
Chi tiết: `docs/state-race-hardening.md` mục #123.

Hạn giao dịch an toàn: `expiresAt = min(now + 15 phút, deadline − 10
phút)` — phiên cổng không bao giờ sống quá hạn giữ trừ hao thời gian
xác nhận/IPN về (OTA-054/055).

Phản hồi (`PaymentTransaction` trong `packages/contracts`):

```json
{
  "paymentTransactionId": "<uuid>",
  "orderId": "<uuid>",
  "amountVnd": 4283000,
  "currency": "VND",
  "status": "OPEN",
  "gateway": "fake",
  "redirectUrl": "https://fake-gateway.invalid/pay/<uuid>",
  "expiresAt": "<ISO>",
  "createdAt": "<ISO>",
  "reused": false
}
```

`amountVnd` = `totalPriceVnd` của đơn (snapshot server). `redirectUrl`
trỏ tới `.invalid` — không bao giờ phân giải được, không phải trang thu
tiền thật; cổng thật sau này thay bằng URL của cổng.

## Khóa theo đơn (hai tab / bấm lại)

- Mỗi đơn tối đa **một** giao dịch `OPEN`: lần đầu `201 reused:false`,
  lần sau (tab khác, retry, gọi đồng thời) `200 reused:true` cùng
  `paymentTransactionId`/`expiresAt` — không mở phiên trả tiền thứ hai.
- Giao dịch `OPEN` đã quá `expiresAt` bị đánh dấu `EXPIRED` và tạo mới
  thay thế (mã mới, `201`).
- PostgreSQL: bảng `payment_transactions` (`apps/api/src/schema.ts`),
  partial unique index một `OPEN`/đơn làm chốt cuối, tạo/tái sử dụng
  trong một transaction khóa hàng đơn `FOR UPDATE`
  (`PgStore.createOrReusePaymentTransaction`). InMemoryStore mirror cùng
  ngữ nghĩa (kiểm điều kiện dùng chung một helper
  `paymentTransactionExpiresAt` để hai store không lệch nhau).
- Event `PAYMENT_TRANSACTION_CREATED` ghi cùng transaction khi tạo mới
  (payload: mã giao dịch, số tiền, tiền tệ, gateway, hạn — không PII);
  tái sử dụng không ghi event.

## Khôi phục sau sự cố

`scripts/restore-drill.sh` hết hạn mọi giao dịch `OPEN` trong DB khôi
phục (→ `EXPIRED`) trước khi bất kỳ API/worker nào chạm vào — phiên
thanh toán từ bản sao lưu không bao giờ dùng lại được; khách mở lại sẽ
tạo giao dịch mới nếu đơn còn đủ điều kiện. Bản sao lưu cũ chưa có bảng
`payment_transactions` vẫn diễn tập bình thường (script kiểm tra bảng
tồn tại trước). Xem `docs/restore-drill.md`.

## Chưa làm / giới hạn

- IPN/webhook của cổng giả đã có ở OTA-054 (`docs/payment-ipn.md`:
  chữ ký HMAC, `OPEN → PAID/FAILED` đúng một lần, lặp idempotent);
  bật fake từ OTA-054 bắt buộc kèm `PAYMENT_GATEWAY_MERCHANT_ID` +
  `PAYMENT_GATEWAY_SECRET` (fail-fast nếu thiếu). Truy vấn khi mất
  IPN, thanh toán muộn `LATE_PAID` và ghi nhận hoàn đã có ở OTA-055
  (`docs/payment-reconciliation.md`, vẫn cổng giả); xuất vé (OTA-056)
  chưa làm, cần sandbox cổng/đại lý thật + quyết định PO (OTA-051).
- Chưa có FE cho luồng này và cờ thanh toán vẫn tắt — khách thật không
  thấy nút thanh toán.
- Số tiền thu theo tổng đã đồng ý (`totalPriceVnd`); chênh giá sau giữ
  đã chặn thanh toán từ OTA-044 nên không thu ở mức giá chưa đồng ý.

Test: `apps/api/test/payment-transaction.test.ts` (tắt mặc định 404,
fake tạo 201, hai tab/đồng thời cùng một giao dịch, hết hạn tạo mới,
không đủ hạn 422, chưa HELD/bị chặn 422, sai session 404, thiếu CSRF
403, amount client không chi phối, production+fake fail-fast, guard
OTA-045 không đổi); `apps/api/test/payment-already-collected.test.ts`
(#123: đã thu tiền chưa hoàn hết → `409` không mở/không reuse,
hoàn toàn phần mở mới được).
