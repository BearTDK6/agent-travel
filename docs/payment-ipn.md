# OTA-054 — Xác thực thông báo thanh toán IPN (cổng giả, mặc định tắt)

Trạng thái: **chưa thu tiền thật, chưa kiểm chứng cổng thật.** Chưa có
hợp đồng/sandbox cổng thanh toán và PO chưa chốt phương án thu tiền
(OTA-045, OTA-051), nên lượt này chỉ dựng IPN cho **cổng giả** trên
giao dịch OTA-053. Không đặt vé thật, không thu tiền thật, không gọi
cổng thật, không xuất vé (OTA-056). Truy vấn khi mất IPN, thanh toán
muộn và ghi nhận hoàn ở OTA-055 (`docs/payment-reconciliation.md`).
Mọi ví dụ dưới đây là dữ liệu giả.

## Bật/tắt (fail closed)

- Mặc định **tắt**: `POST /api/v1/payment-gateway/ipn` trả
  `404 NOT_FOUND` y hệt đường dẫn không tồn tại (giữ hành vi OTA-045),
  kể cả callback ký đúng.
- Chỉ bật khi `PAYMENT_GATEWAY_MODE=fake` (đúng chuỗi `fake`) ngoài
  production; `NODE_ENV=production` + fake → fail-fast lúc khởi động
  như OTA-053.
- Fake mode **bắt buộc** thêm `PAYMENT_GATEWAY_MERCHANT_ID` và
  `PAYMENT_GATEWAY_SECRET` (tối thiểu 16 ký tự): thiếu/ngắn → API từ
  chối khởi động (fail-fast, cùng tinh thần `SESSION_SECRET` #110).
  Không có secret placeholder mặc định — placeholder công khai sẽ cho
  phép bất kỳ ai giả callback "đã trả tiền" trên bản dev/demo bật cổng
  giả. Secret chỉ nằm ở biến môi trường/kho bí mật, không log, không
  lưu DB, không commit (`.env.example` chỉ ghi tên biến).
- Bật cổng giả không đổi guard OTA-045 hay cờ
  `SystemConfig.featureFlags.payment/ticketing`.

## Endpoint và payload

`POST /api/v1/payment-gateway/ipn` là server-to-server (cổng → API):
**không** dùng session cookie/CSRF của khách; chữ ký HMAC là xác thực.
Body JSON:

```json
{
  "merchantId": "fake-merchant-054",
  "paymentTransactionId": "<uuid giao dịch OTA-053 — mã đối soát>",
  "gatewayTransactionId": "fake-gw-123",
  "amountVnd": 4283000,
  "currency": "VND",
  "status": "PAID",
  "signature": "<HMAC-SHA256 hex>"
}
```

`status` chỉ `PAID` hoặc `FAILED`. Trường thừa bị bỏ qua (không nằm
trong phần ký). Mã merchant/gateway chỉ gồm `[A-Za-z0-9._:-]`
(tối đa 128 ký tự) để chuỗi ký không mơ hồ.

Chữ ký: HMAC-SHA256, hex thường, khóa `PAYMENT_GATEWAY_SECRET`, trên
chuỗi canonical có version (dòng ngăn cách `\n`):

```
v1
<merchantId>
<paymentTransactionId>
<gatewayTransactionId>
<amountVnd>
<currency>
<status>
```

So sánh chữ ký timing-safe. Ký thử bằng dữ liệu giả (Node):

```js
const { createHmac } = require("node:crypto");
const payload = {
  merchantId: "fake-merchant-054",
  paymentTransactionId: "<uuid>",
  gatewayTransactionId: "fake-gw-123",
  amountVnd: 4283000, currency: "VND", status: "PAID",
};
const canonical = ["v1", payload.merchantId, payload.paymentTransactionId,
  payload.gatewayTransactionId, String(payload.amountVnd),
  payload.currency, payload.status].join("\n");
payload.signature = createHmac("sha256", process.env.PAYMENT_GATEWAY_SECRET)
  .update(canonical).digest("hex");
```

Helper dùng chung trong code: `signPaymentIpn` /
`verifyPaymentIpnSignature` (`apps/api/src/payment-gateway.ts`); type
payload ở `packages/contracts` (`PaymentIpnRequest/Response`).

## Kiểm tra và ngữ nghĩa

Thứ tự: hình dạng payload → chữ ký → mã merchant → trạng thái lưu trữ
(trong store, dưới khóa hàng giao dịch ở Postgres):

| Kiểm tra | Không đạt |
|---|---|
| Đủ trường, đúng kiểu (`amountVnd` số nguyên dương, `status` PAID/FAILED, id đúng dạng) | từ chối chung |
| Chữ ký HMAC đúng | từ chối chung |
| `merchantId` khớp `PAYMENT_GATEWAY_MERCHANT_ID` | từ chối chung |
| Giao dịch tồn tại, `amountVnd` + `currency` khớp snapshot phía server | từ chối chung |
| Giao dịch còn `OPEN` chưa quá `expiresAt`, hoặc đã hết hạn nhưng kết quả là `PAID` (→ `LATE_PAID`, OTA-055) | từ chối chung (chỉ `FAILED` muộn bị từ chối) |
| `gatewayTransactionId` chưa ghi trên giao dịch khác | từ chối chung |

- **Từ chối chung**: mọi lỗi trên đều là
  `400 PAYMENT_IPN_REJECTED` với cùng một message, **không ghi gì**
  (kể cả không tự đánh dấu `EXPIRED` giao dịch OPEN quá hạn — việc đó
  vẫn là sweep của OTA-053) và không lộ giao dịch có tồn tại hay số
  tiền của nó. Không log secret/chữ ký/PII.
- **Hợp lệ lần đầu**: `OPEN → PAID` (hoặc `FAILED`), ghi
  `gateway_transaction_id` + `result_at` (cột mới ở
  `payment_transactions`, unique một phần trên mã gateway) và đúng
  **một** event `PAYMENT_TRANSACTION_PAID`/`_FAILED` cùng transaction
  (payload: mã giao dịch, mã gateway, số tiền, tiền tệ — không chữ
  ký/PII). Trả `200 {received:true, paymentTransactionId, status,
  duplicate:false}`.
- **Lặp lại y hệt** (cùng kết quả + cùng mã gateway, kể cả đến sau
  `expiresAt`): `200 … duplicate:true`, không event/trạng thái trùng,
  không sinh lệnh xuất vé — cổng cứ retry an toàn. Gọi đồng thời nhiều
  callback giống nhau cũng chỉ một lần hiệu ứng (khóa hàng Postgres /
  thân hàm nguyên tử InMemory).
- **Xung đột** sau khi đã có kết quả (vd đã `PAID` rồi báo `FAILED`,
  hoặc `PAID` với mã gateway khác; chỉ tới được khi chữ ký đúng):
  `409 PAYMENT_IPN_CONFLICT`, trạng thái đã ghi **không bao giờ lật**,
  không event mới.
- IPN chỉ ghi kết quả lên giao dịch + event: **không** đổi trạng thái
  đơn, không xuất vé (OTA-056). Đơn vẫn `HELD` sau IPN `PAID` cho tới
  lượt xuất vé.
- **Thanh toán muộn (OTA-055, thay thế hành vi từ chối của OTA-054)**:
  IPN `PAID` xác thực cho giao dịch `EXPIRED`/`OPEN` quá hạn →
  `LATE_PAID` + event `PAYMENT_LATE_PAID` (`source: "IPN"`) + mở ca hỗ
  trợ chưa gán, vẫn trả `200 status:"PAID"`; `FAILED` muộn vẫn từ chối
  chung không ghi gì. Chi tiết: `docs/payment-reconciliation.md`.

Khôi phục sau sự cố: restore drill (OTA-052/053) vẫn chỉ hết hạn giao
dịch `OPEN`; script không tham chiếu cột OTA-054 nên bản sao lưu cũ
chưa có cột/bảng vẫn diễn tập bình thường. Giao dịch đã `PAID/FAILED`
trong bản sao lưu giữ nguyên kết quả đã ghi (không có lệnh xuất vé nào
tự sinh từ drill).

## Chưa làm / giới hạn

- Chưa kiểm chứng với cổng thật: định dạng payload/chữ ký, mã lỗi
  gateway mong đợi, IP allowlist, retry policy đều phải chốt lại theo
  tài liệu + sandbox của cổng được chọn (OTA-051) trước khi bật thật;
  scheme `v1` ở đây là của cổng giả.
- Chưa có rate-limit riêng cho IPN (chữ ký sai bị từ chối trước khi
  chạm DB). Truy vấn trạng thái/ghi nhận hoàn đã có ở OTA-055 trên
  cổng giả.
- `FAILED` là kết quả cuối của giao dịch đó; khách muốn trả lại mở
  giao dịch mới (OTA-053 tạo mới khi không còn `OPEN`; có test).

Test: `apps/api/test/payment-ipn.test.ts` (cấu hình fail-fast, ký/
xác thực, PAID hợp lệ không session/CSRF, lặp idempotent, đồng thời
chỉ một hiệu ứng, FAILED→PAID và PAID→FAILED xung đột không lật, sai
chữ ký/merchant/tiền/tiền tệ/không tồn tại/thiếu trường cùng một lỗi
chung không ghi gì, mã gateway tái sử dụng bị từ chối, PAID muộn →
LATE_PAID + ca hỗ trợ / FAILED muộn từ chối (OTA-055), mặc định tắt
404).
