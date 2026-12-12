# OTA-055 — Truy vấn khi mất IPN, thanh toán muộn, ghi nhận hoàn (cổng giả, mặc định tắt)

Trạng thái: **chưa thu/hoàn tiền thật, chưa kiểm chứng cổng thật.**
Chưa có hợp đồng/sandbox cổng thanh toán và PO chưa chốt phương án
thu tiền (OTA-045, OTA-051), nên lượt này chỉ dựng truy vấn/hoàn cho
**cổng giả** trên giao dịch OTA-053/054. Không đặt vé thật, không thu
tiền thật, không chuyển tiền hoàn thật, không gọi cổng thật, không
xuất vé (OTA-056). Mọi ví dụ dưới đây là dữ liệu giả.

## Bật/tắt (fail closed)

- Mặc định **tắt**: cả hai endpoint dưới đây trả `404 NOT_FOUND` y hệt
  đường dẫn không tồn tại (giữ hành vi OTA-045), kể cả khi gọi kèm
  bearer token nhân viên hợp lệ — kiểm tra tắt chạy trước xác thực
  nhân viên.
- Chỉ bật khi `PAYMENT_GATEWAY_MODE=fake` ngoài production, kèm
  `PAYMENT_GATEWAY_MERCHANT_ID` + `PAYMENT_GATEWAY_SECRET` như
  OTA-054 (thiếu → fail-fast lúc khởi động; production + fake →
  fail-fast). Bật cổng giả không đổi guard OTA-045 hay cờ
  `SystemConfig.featureFlags.payment/ticketing`.
- Cả hai endpoint là thao tác hỗ trợ: bearer token nhân viên
  (`SUPPORT_STAFF`, OTA-042), chỉ **nhân viên đang phụ trách đơn hoặc
  trưởng ca** (`support_lead`) mới gọi được; người khác → `403
  SUPPORT_FORBIDDEN` và bị ghi audit `DENIED`. Mọi lần ghi thành công
  (kể cả lặp idempotent) ghi audit `PAYMENT_RECONCILIATION` /
  `PAYMENT_REFUND` với chi tiết không PII (mã giao dịch, số tiền, lý
  do — không chữ ký, không mã bằng chứng).

## Truy vấn khi mất IPN

Khi IPN không về (mất mạng, cổng lỗi), nhân viên truy vấn cổng và gửi
kết quả **đã ký** vào:

`POST /api/v1/support/orders/:orderId/payment-reconciliation`

Body là kết quả truy vấn của cổng giả, ký HMAC canonical v1 **cùng
scheme với IPN** (OTA-054, `docs/payment-ipn.md`):

```json
{
  "merchantId": "fake-merchant-055",
  "paymentTransactionId": "<uuid giao dịch OTA-053 — mã đối soát>",
  "gatewayTransactionId": "fake-gw-123",
  "amountVnd": 4283000,
  "currency": "VND",
  "status": "PAID",
  "signature": "<HMAC-SHA256 hex>"
}
```

Kiểm tra theo thứ tự hình dạng → chữ ký → mã merchant → trạng thái
lưu trữ (trong store, dưới khóa hàng đơn + giao dịch ở Postgres),
dùng chung logic quyết định với IPN (`paymentResultDecision`):

| Kiểm tra | Không đạt |
| --- | --- |
| Đủ trường, đúng kiểu, `status` PAID/FAILED | từ chối chung |
| Chữ ký HMAC đúng, `merchantId` khớp cấu hình | từ chối chung |
| Giao dịch thuộc đúng đơn trên đường dẫn | từ chối chung |
| `amountVnd` + `currency` khớp snapshot phía server | từ chối chung |
| `gatewayTransactionId` chưa ghi trên giao dịch khác | từ chối chung |

- **Từ chối chung**: `400 PAYMENT_RECONCILIATION_REJECTED` cùng một
  message, **không ghi gì**, không lộ giao dịch có tồn tại/thuộc đơn
  nào hay số tiền của nó.
- **Hợp lệ lần đầu, giao dịch còn `OPEN` chưa hết hạn**: →
  `PAID`/`FAILED`, ghi `gateway_transaction_id` + `result_at` và đúng
  **một** event `PAYMENT_TRANSACTION_PAID`/`_FAILED` với
  `source: "QUERY"` trong payload (IPN ghi `source: "IPN"`). Trả
  `200 {received:true, orderId, paymentTransactionId, status,
  duplicate:false}`.
- **Lặp lại y hệt**: `200 … duplicate:true`, không event/trạng thái
  trùng. **Xung đột** sau khi đã có kết quả (vd đã `PAID` rồi báo
  `FAILED`, hoặc `PAID` với mã gateway khác): `409
  PAYMENT_RECONCILIATION_CONFLICT`, trạng thái đã ghi không bao giờ
  lật, không event mới.

## Thanh toán muộn → `LATE_PAID` + ca hỗ trợ

Giao dịch `EXPIRED` (hoặc `OPEN` đã quá `expiresAt` nhưng chưa được
sweep) mà kết quả xác thực là `PAID` — qua truy vấn **hoặc IPN đến
muộn** — nghĩa là tiền thật đã trả cho một phiên đã hết hạn. Thay vì
từ chối (hành vi OTA-054, nay được thay thế), hệ thống:

- chuyển giao dịch → **`LATE_PAID`**, ghi `gateway_transaction_id` +
  `result_at`, ghi đúng một event `PAYMENT_LATE_PAID` (payload: mã
  giao dịch, mã gateway, số tiền, tiền tệ, `source: IPN|QUERY`);
- **mở ca hỗ trợ chưa gán** trong cùng transaction: `INSERT
  support_cases (assignee NULL)` nếu đơn chưa có ca (ca đã có người
  phụ trách thì giữ nguyên người đó), và set
  `orders.support_escalated_at` nếu chưa có;
- **không** đổi `orders.status`, **không** xuất vé — nhân viên xử lý
  thủ công (liên hệ khách, giữ/xuất vé theo quy trình sau OTA-056,
  hoặc ghi nhận hoàn bên dưới).

Lặp lại `PAID` muộn y hệt → `duplicate:true`; báo `FAILED` sau
`LATE_PAID` → xung đột `409`. Ngược lại, `FAILED` muộn trên giao dịch
đã hết hạn vẫn bị từ chối chung `400` không ghi gì như OTA-054 (không
có tiền nào cần giữ dấu). IPN muộn vẫn được trả `200 status:"PAID"`
để cổng ngừng retry; trạng thái lưu trữ là `LATE_PAID`.

Đua đồng thời: hai giao dịch khác nhau tranh cùng một
`gatewayTransactionId` qua truy vấn/IPN — unique index một phần trên
`gateway_transaction_id` chặn bên thua, API trả từ chối chung `400`
(không `500`), cùng cách xử lý `23505` như QA #114.

## Return URL không đổi trạng thái

**Không có route return nào ghi trạng thái.** Trình duyệt khách quay
về từ cổng (kể cả kèm `?status=PAID&paymentTransactionId=...`) không
được tin: `GET/POST /api/v1/payment-gateway/return` trả `404` (POST
không có CSRF còn bị `403` trước), giao dịch/đơn/event không đổi —
có test chứng minh. Chỉ kết quả xác thực chữ ký (IPN hoặc truy vấn
của nhân viên) mới ghi nhận kết quả thanh toán.

## Ghi nhận hoàn có bằng chứng

`POST /api/v1/support/orders/:orderId/payment-refunds` — nhân viên
phụ trách/trưởng ca, header **`Idempotency-Key` bắt buộc** (tối đa
128 ký tự an toàn):

```json
{
  "paymentTransactionId": "<uuid>",
  "amountVnd": 1000,
  "reason": "LATE_PAYMENT",
  "evidenceRef": "EV-2026-0001"
}
```

- Chỉ giao dịch **`PAID`/`LATE_PAID` thuộc đúng đơn** mới ghi nhận
  hoàn được; giao dịch chưa trả/thất bại → `422
  PAYMENT_REFUND_NOT_ALLOWED`; giao dịch không tồn tại hoặc thuộc
  đơn khác → cùng một `404` (không lộ tồn tại).
- `amountVnd` nguyên dương; **tổng hoàn lũy kế không vượt số đã
  trả** — vượt → `422 PAYMENT_REFUND_EXCEEDS_PAID`, không ghi gì.
  Hoàn một phần được (giao dịch giữ `PAID`/`LATE_PAID`); đủ 100% →
  **`REFUNDED`**.
- `reason` thuộc enum: `LATE_PAYMENT`, `CUSTOMER_REQUEST`,
  `DUPLICATE_PAYMENT`, `SERVICE_FAILURE`, `OTHER`.
- `evidenceRef` bắt buộc: mã bằng chứng mờ, charset
  `[A-Za-z0-9._:/-]` tối đa 128 ký tự (không khoảng trắng/`@` nên
  không chứa được email/liên hệ khách).
- Ghi bảng **`payment_refunds`** (migration idempotent trong
  `apps/api/src/schema.ts`: id UUID, FK giao dịch + đơn, số tiền,
  tiền tệ, lý do, mã bằng chứng, người ghi, `idempotency_key`
  UNIQUE, thời điểm) + event `PAYMENT_REFUND_RECORDED` (không chứa
  mã bằng chứng) + audit hỗ trợ, cùng transaction; khóa hàng đơn +
  giao dịch ở Postgres nên hai lần ghi đồng thời không vượt tổng.
- Idempotency: cùng key + cùng payload → `200` trả bản ghi cũ
  (`duplicate:true`), không ghi thêm — kể cả khi lần ghi đầu đã đưa
  giao dịch lên `REFUNDED`; cùng key khác payload → `409
  IDEMPOTENCY_CONFLICT`.
- Phản hồi `201` (lần đầu) / `200` (lặp):
  `{refund, duplicate, transactionStatus, refundedTotalVnd,
  recordedOnly:true}`.

**Chỉ ghi nhận, không chuyển tiền thật.** Endpoint này không gọi
cổng/ngân hàng nào; tiền hoàn (nếu có) đi qua kênh ngoài hệ thống và
nhân viên ghi lại bằng chứng tại đây. Khi có cổng thật (OTA-051),
lệnh hoàn thật phải là một lượt riêng có sandbox/QA.

## Khôi phục sau sự cố

Restore drill (OTA-052/053) vẫn chỉ hết hạn giao dịch `OPEN`;
`payment_refunds` là **lịch sử** nên drill giữ nguyên, chỉ đếm
(`payment_refunds_total`, `payment_refunds_amount_vnd`) và kiểm tra
bảng tồn tại trước — bản sao lưu cũ chưa có bảng vẫn diễn tập bình
thường (in `payment_refunds_table=absent`). Giao dịch
`LATE_PAID`/`REFUNDED` trong bản sao lưu giữ nguyên trạng thái; tiền
đã về cho giao dịch bị drill hết hạn phải đối soát thủ công qua
truy vấn ở trên, không tự áp vào đơn.

## Chưa làm / giới hạn

- Chưa kiểm chứng với cổng thật: API truy vấn trạng thái, định dạng
  ký kết quả truy vấn, lệnh hoàn thật, mã lỗi gateway mong đợi đều
  phải chốt lại theo tài liệu + sandbox của cổng được chọn (OTA-051)
  trước khi bật thật; scheme canonical v1 ở đây là của cổng giả.
- Chưa có FE cho nhân viên ở hai endpoint này (dùng API trực tiếp);
  cờ thanh toán vẫn tắt với khách.
- Xuất vé sau thanh toán (kể cả xử lý `LATE_PAID` thành vé) là
  OTA-056; lượt này chỉ ghi nhận và mở ca.
- Chưa có rate-limit riêng cho truy vấn/hoàn (đã có xác thực nhân
  viên + phạm vi phụ trách + audit).

Test: `apps/api/test/payment-reconciliation.test.ts` (truy vấn PAID/
FAILED nguồn QUERY, lặp/xung đột, từ chối chung không ghi, phạm vi
403/audit, mã gateway tái sử dụng, thanh toán muộn qua truy vấn/IPN
mở ca chưa gán/giữ người phụ trách, FAILED muộn từ chối, return URL
không đổi trạng thái, hoàn một phần/đủ 100%/vượt tổng/idempotency/
đồng thời, mặc định tắt 404) và phần thanh toán muộn cập nhật trong
`apps/api/test/payment-ipn.test.ts`.
