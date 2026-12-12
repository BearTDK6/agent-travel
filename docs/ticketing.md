# OTA-056 — Xuất vé có nhân viên hỗ trợ (provider giả, mặc định tắt)

Trạng thái: **chưa xuất vé thật, chưa kiểm chứng đại lý/BGT thật.**
Chưa có quyền xuất vé qua đại lý, chưa có sandbox và PO chưa chốt
phương án tự động hay nhân viên (OTA-045, OTA-051), nên lượt này
chọn luồng **nhân viên hỗ trợ xuất vé** trên **provider giả**:
một bên khởi tạo duy nhất, timeout phải đối chiếu trước khi thử
lại, và chỉ đánh dấu đã xuất khi chứng từ đủ cho mọi khách.
Không đặt vé thật, không thu tiền thật, không xuất vé thật, không
gọi BGT/Airdata book/issue. Mọi ví dụ dưới đây là dữ liệu giả.

## Bật/tắt (fail closed)

- Mặc định **tắt**: cả hai endpoint dưới đây trả `404 NOT_FOUND` y
  hệt đường dẫn không tồn tại (giữ hành vi OTA-045), kể cả khi gọi
  kèm bearer token nhân viên hợp lệ — kiểm tra tắt chạy trước xác
  thực nhân viên.
- Chỉ bật khi `TICKETING_MODE=fake` ngoài production; production +
  fake → API **fail-fast lúc khởi động**. Bật provider giả không
  đổi guard OTA-045 hay cờ `SystemConfig.featureFlags.ticketing`
  (vẫn `false` với khách), và docker compose không truyền biến này.
- Cả hai endpoint là thao tác hỗ trợ: bearer token nhân viên
  (`SUPPORT_STAFF`, OTA-042), chỉ **nhân viên đang phụ trách đơn
  hoặc trưởng ca** (`support_lead`) mới gọi được; người khác →
  `403 SUPPORT_FORBIDDEN` và bị ghi audit `DENIED`. Mọi lần ghi
  thành công ghi audit `TICKETING` / `TICKETING_RECONCILE` với chi
  tiết không PII (mã attempt, trạng thái, số chứng từ — không số
  vé đầy đủ).

## Khởi tạo xuất vé — chỉ một bên

`POST /api/v1/support/orders/:orderId/ticketing`, header
**`Idempotency-Key` bắt buộc** (tối đa 128 ký tự an toàn):

```json
{ "paymentTransactionId": "<uuid giao dịch đã PAID>" }
```

Điều kiện (kiểm tra dưới khóa hàng đơn ở Postgres, trước khi ghi
bất cứ thứ gì; không đạt → `422`, không tạo attempt, không gọi
provider):

| Kiểm tra | Không đạt |
| --- | --- |
| Đơn `HELD`, không `PARTIAL`/đổi giờ/chênh giá, có PNR, hạn giữ còn phía trước | `422 TICKETING_NOT_ALLOWED` |
| Mọi chặng `HELD` đủ mọi khách (khứ hồi: cả hai chiều) | `422 TICKETING_NOT_ALLOWED` |
| Giao dịch thuộc đúng đơn (sai đơn/không tồn tại → cùng một `404`) | `404 NOT_FOUND` |
| Giao dịch `PAID` đúng tổng tiền đơn, VND, chưa ghi nhận hoàn nào | `422 TICKETING_PAYMENT_NOT_PAID` |

`LATE_PAID` **không** đủ điều kiện: tiền về sau khi hết hạn giữ
(OTA-055) phải được hỗ trợ xử lý giữ chỗ trước, không xuất vé trên
một giữ chỗ có thể đã chết.

**Một bên khởi tạo duy nhất:** attempt được claim nguyên tử
(bảng `ticketing_attempts`, partial unique index một attempt
`ISSUING`/`UNKNOWN`/`TICKETED` cho mỗi đơn). Chỉ người claim được
attempt `ISSUING` mới gọi `provider.issue()`; người thứ hai (kể cả
trưởng ca, kể cả đồng thời) nhận `409
TICKETING_ALREADY_INITIATED` và provider không bị gọi thêm. Lặp
lại cùng `Idempotency-Key` + cùng nội dung trả attempt cũ
(`200`, `duplicate:true`) mà không gọi provider; cùng key khác
nội dung → `409 IDEMPOTENCY_CONFLICT`. Provider cũng phải
idempotent theo `attemptId` (hợp đồng cho adapter thật sau này).

Kết quả khởi tạo:

- Provider trả chứng từ và **xác minh đủ** (mục dưới) → attempt +
  đơn `TICKETED`, `201`, `nextAction:"NONE"`, chứng từ che
  (`***1234`).
- Provider từ chối chắc chắn (không xuất gì) → attempt `FAILED`,
  đơn giữ `HELD`, `201`, `nextAction:"RETRY_WITH_NEW_KEY"` — khởi
  tạo lại bằng key mới là an toàn.
- Provider **timeout/lỗi không rõ** → attempt `UNKNOWN`, đơn giữ
  `HELD` + escalate hỗ trợ, `202`, `nextAction:"RECONCILE"`.
  Tuyệt đối không đoán đã xuất hay chưa, không khởi tạo lại.

## Timeout → đối chiếu trước, không thử lại mù

`POST /api/v1/support/orders/:orderId/ticketing/reconcile`
(body `{}` = attempt active mới nhất, hoặc `{ "attemptId": ... }`):

- Attempt đã `TICKETED`/`FAILED`: trả lại nguyên trạng
  (`duplicate:true`), **không gọi provider**.
- Attempt `ISSUING`/`UNKNOWN`: truy vấn provider theo
  `attemptId` **trước** — reconcile không bao giờ gọi `issue()`:
  - Provider xác nhận đã xuất + chứng từ xác minh đủ → `TICKETED`.
  - Provider xác nhận chắc chắn **chưa xuất** (`NOT_ISSUED`,
    không đang xử lý) → attempt `FAILED`, lúc này mới được khởi
    tạo lại bằng key mới.
  - Provider chưa chứng minh được (`UNKNOWN`, lỗi, mất trạng
    thái) → attempt giữ `UNKNOWN`, `202`, vẫn chặn khởi tạo mới
    cho tới khi đối chiếu ra kết quả hoặc người xử lý thủ công.

## Xác minh chứng từ cho mọi khách

Đơn chỉ thành `TICKETED` khi bộ chứng từ provider trả chứa
**đúng một chứng từ `ISSUED` cho mỗi khách trên mỗi chặng** —
thiếu, thừa, trùng khách/chặng hoặc trùng số chứng từ đều bị từ
chối: attempt chuyển/giữ `UNKNOWN` với lý do
`DOCUMENT_VERIFICATION_FAILED`, đơn giữ `HELD`, không chứng từ
nào được lưu như đã xác minh. Đối chiếu sau đó trả bộ đầy đủ thì
mới xuất thành công.

Chứng từ đã xác minh lưu ở `ticket_documents`: chỉ **sha256 của
số chứng từ + 4 ký tự cuối** (đối chiếu bản ghi provider bằng
cách hash, như `reconciliation_log`), unique theo
(attempt, khách, chặng) và theo hash. Số đầy đủ không vào DB,
event, audit, log hay phản hồi API. Event `TICKETING_INITIATED` /
`TICKETING_UNKNOWN` / `TICKETING_TICKETED` / `TICKETING_FAILED`
ghi cùng transaction với chuyển trạng thái, payload chỉ mã +
số lượng.

Đơn `TICKETED` là terminal với giữ chỗ: worker không hết hạn,
không retrieve hạ cấp, không ghi nhận hoàn tiền khi chưa có luồng
void/hủy (OTA sau); hết hạn giữ cũng né đơn đang có attempt
`ISSUING`/`UNKNOWN` để không kéo sập một lượt xuất đang dở.

## Khôi phục sau sự cố

Restore drill (OTA-052) chuyển attempt `ISSUING` trong bản sao
lưu thành `UNKNOWN` (`RESTORE_DRILL`) — kết quả chưa chứng minh
được sau khôi phục, phải reconcile trước khi khởi tạo lại;
`TICKETED`/`UNKNOWN`/`FAILED` và `ticket_documents` là lịch sử,
giữ nguyên và chỉ đếm. Bản sao lưu cũ chưa có bảng vẫn diễn tập
bình thường.

## Chưa làm / giới hạn

- Chưa kiểm chứng với đại lý/BGT thật: quyền xuất vé, API
  issue/retrieve chứng từ, định dạng vé, quy tắc void/hủy và thời
  hạn đối chiếu phải chốt theo hợp đồng + sandbox (OTA-002/051)
  trước khi bật thật; provider giả ở đây chỉ chứng minh máy trạng
  thái an toàn.
- Chưa có FE cho nhân viên ở hai endpoint này (dùng API trực
  tiếp); bàn hỗ trợ khách vẫn không có nút xuất vé (OTA-047).
- Gửi/cho khách truy cập vé đã làm ở OTA-057
  (docs/itinerary-delivery.md): chuyển `TICKETED` xếp hàng
  `TICKET_ISSUED` cùng transaction, dedupe theo attempt (phiên
  bản vé), link hành trình ký HMAC sinh lúc gửi. Đổi/hủy/void vé
  sau xuất thuộc các OTA sau. Chưa có rate-limit riêng (đã có
  xác thực nhân viên + phạm vi phụ trách + audit).

Test: `apps/api/test/ticketing.test.ts` (xuất thành công 2 khách
× 2 chặng + chặn người khởi tạo thứ hai/replay/reconcile trùng,
timeout-đã-xuất → UNKNOWN → reconcile TICKETED, timeout-chưa-xuất
→ FAILED → thử lại an toàn, từ chối → FAILED, chứng từ thiếu
không xuất được, điều kiện PAID/bị chặn/hết hạn/đã hoàn, phạm vi
403/audit, đồng thời chỉ một người claim, xác minh trùng/thừa ở
store, mặc định tắt 404 + fake bị từ chối ở production) và
`apps/web/test/order-tracking.test.ts` (trạng thái TICKETED).
