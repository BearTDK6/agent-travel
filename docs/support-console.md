# Bàn hỗ trợ nội bộ (OTA-042, #43; giao diện OTA-047, #48; vận hành OTA-060, #61)

Backend cho nhân viên hỗ trợ tra cứu và xử lý đơn: tìm đơn, nhận việc
(claim), ghi chú, đồng bộ lại trạng thái từ hãng (sync), trả việc
(release), kèm giao diện console FE tối thiểu (OTA-047) và trang vận
hành OTA-060: hàng chờ **đã thu chưa xuất** / **chênh lệch**, ghi bằng
chứng hoàn (chỉ ghi nhận, OTA-055), xuất vé giả / đối soát xuất vé
(OTA-056). Tài liệu này là hợp đồng API + mô tả giao diện.

## Xác thực nhân viên

- Header `Authorization: Bearer <token>` cho mọi endpoint `/api/v1/support/*`
  (không dùng cookie khách, nên không cần CSRF).
- Danh sách nhân viên cấu hình qua biến môi trường `SUPPORT_STAFF`,
  dạng `id:role:token` ngăn cách bằng dấu phẩy, role là `support` hoặc
  `support_lead`. Ví dụ (token giả): `lead1:support_lead:<token-dai>,agent1:support:<token-dai>`.
- Token tối thiểu 16 ký tự, lấy từ kho bí mật, không commit vào repo.
  So sánh token bằng bản băm sha256 + `timingSafeEqual`.
- Chưa cấu hình hoặc cấu hình sai → `503 SUPPORT_NOT_CONFIGURED`
  (fail closed: bàn hỗ trợ tắt hẳn). Thiếu/sai token → `401 SUPPORT_UNAUTHORIZED`.

## Endpoint

| Việc | Endpoint | Ghi chú |
|---|---|---|
| Tìm đơn | `GET /api/v1/support/orders?code=&status=&assignee=&createdFrom=&createdTo=&queue=` | Cần ≥1 tiêu chí, tối đa 50 kết quả, mới nhất trước |
| Xem đơn | `GET /api/v1/support/orders/:orderId` | Chi tiết đã che + ghi chú + trạng thái vận hành |
| Nhận việc | `POST /api/v1/support/orders/:orderId/claim` | Xem quy tắc claim bên dưới |
| Trả việc | `POST /api/v1/support/orders/:orderId/release` | Người phụ trách hoặc trưởng ca |
| Ghi chú | `POST /api/v1/support/orders/:orderId/notes` `{body}` | 1..2000 ký tự, người phụ trách hoặc trưởng ca |
| Đồng bộ | `POST /api/v1/support/orders/:orderId/sync` | Xếp hàng đọc lại từ hãng (OTA-031), chống trùng khi đang chờ |
| Đối soát thanh toán | `POST /api/v1/support/orders/:orderId/payment-reconciliation` | OTA-055, chỉ khi fake gateway bật, còn lại `404` |
| Ghi nhận hoàn | `POST /api/v1/support/orders/:orderId/payment-refunds` | OTA-055/060, chỉ khi fake gateway bật, còn lại `404`; cần `Idempotency-Key` |
| Xuất vé giả | `POST /api/v1/support/orders/:orderId/ticketing` | OTA-056/060, chỉ khi `TICKETING_MODE=fake`, còn lại `404`; cần `Idempotency-Key` |
| Đối soát xuất vé | `POST /api/v1/support/orders/:orderId/ticketing/reconcile` | OTA-056/060, chỉ khi `TICKETING_MODE=fake`, còn lại `404` |

Tiêu chí tìm kiếm được phép **chỉ** gồm: `code` (khớp đúng mã đơn hoặc
PNR, không phân biệt hoa thường), `status` (một trạng thái đơn hợp lệ),
`assignee` (`me` = việc của tôi, `unassigned` = chưa ai nhận),
`createdFrom`/`createdTo` (ngày `YYYY-MM-DD` hoặc thời điểm ISO) và
`queue` (OTA-060, xem dưới). Tham số lạ (email, SĐT, tên khách...) →
`400`: tìm kiếm hỗ trợ không bao giờ là tra cứu theo thông tin cá nhân.

## Hàng chờ vận hành (OTA-060)

`queue` chỉ nhận hai giá trị enum cố định, kết hợp được với mọi tiêu
chí còn lại (vd `queue=discrepancy&assignee=me`); giá trị lạ → `400`.
Phân loại do **máy chủ** suy ra từ dữ kiện đã ghi (giao dịch thanh
toán, hoàn đã ghi nhận, lượt xuất vé mới nhất, cờ trên đơn) tại tầng
store/query **trước** giới hạn 50 — không lọc 50 kết quả đầu phía API,
nên ca cũ thuộc hàng chờ không bị ca mới ngoài hàng chờ che mất.
`InMemoryStore` và `PgStore` (SQL) dùng cùng một định nghĩa; audit
`SEARCH` chỉ ghi loại tiêu chí (`queue` nằm trong danh sách loại),
không ghi thêm gì khác.

- `paid-not-ticketed` (**đã thu chưa xuất**): đã thu tiền
  (`PAID`/`LATE_PAID`, kể cả giao dịch đã chuyển `REFUNDED` khi cộng
  dồn) mà tổng ghi hoàn chưa đủ số đã thu, đơn chưa `TICKETED` và
  lượt xuất vé mới nhất chưa `TICKETED`. Lượt `ISSUING`/`UNKNOWN` vẫn
  là chưa xuất. Hoàn đủ hoặc chưa thu thì không thuộc hàng chờ này.
- `discrepancy` (**chênh lệch**): có ít nhất một lý do trong
  `operations.discrepancyReasons`:
  - `LATE_PAID` — thu muộn sau hết hạn, chưa ghi hoàn đủ;
  - `PARTIAL_REFUND` — đã ghi hoàn một phần, còn tiền đang giữ;
  - `PRICE_MISMATCH` / `SCHEDULE_CHANGED` / `PAYMENT_BLOCKED` — chênh
    giá / đổi giờ bay / giữ một phần (`PARTIAL`) đang chặn thanh toán;
  - `TICKETING_UNKNOWN` — xuất vé chưa rõ kết quả, phải đối soát trước;
  - `TICKETING_FAILED` — xuất vé thất bại (chắc chắn chưa xuất) mà
    tiền vẫn đang giữ;
  - `PAID_NOT_TICKETABLE` — đã thu nhưng không đủ điều kiện xuất vé
    như hiện trạng (không còn `HELD`, hết hạn giữ, chặng chưa đủ, số
    tiền thu không khớp tổng đơn...) và không có lý do cụ thể nào
    khác giải thích; đơn `PAID` đủ điều kiện chờ nhân viên xuất là
    việc thường của hàng chờ đã thu chưa xuất, không phải chênh lệch;
  - `DUPLICATE_PAYMENT` — nhiều hơn một giao dịch đã thu còn giữ tiền;
  - `REFUNDED_AFTER_TICKETING` — đã ghi hoàn đủ nhưng vé đã xuất.
  Ca đã ghi hoàn đủ (kể cả thu muộn / xuất thất bại) là đã xử lý xong
  và rời hàng chờ chênh lệch, trừ khi còn lý do khác.

## Trạng thái vận hành trong phản hồi (OTA-060)

Mọi dòng danh sách và chi tiết đều kèm `operations` do máy chủ suy ra
(`SupportOperations` trong `@ota/contracts`):

- `queues`: các hàng chờ đơn đang thuộc (`paid-not-ticketed`,
  `discrepancy`), có thể rỗng hoặc cả hai;
- `discrepancyReasons`: như trên;
- `payment`: `state` (`none`/`open`/`expired`/`failed`/`paid`/
  `late-paid`/`partially-refunded`/`refunded`/
  `provider-paid-not-held` — hãng/agency đã ghi nhận thu tiền QR
  nhưng chưa xác nhận giữ chỗ, không khẳng định số tiền nên
  `paidAmountVnd`/`providerPaidAmountVnd` bằng 0, tuyệt đối không đọc
  là chưa thu tiền; deadline `payBy` của ca này hiện là “Hạn xác
  nhận giữ chỗ”, không phải “Hạn thanh toán”), `paidAmountVnd` (tổng
  đã thu), `refundedTotalVnd` (tổng đã ghi hoàn — gồm cả hoàn agency
  thủ công đã ghi nhận `outcome=REFUNDED` khi tiền do hãng/agency giữ,
  không cộng trùng tiền cổng; hoàn đủ đọc `refunded` và rời
  `paid-not-ticketed`, hoàn một phần đọc `partially-refunded` +
  `PARTIAL_REFUND`), `refundableVnd`
  (còn có thể ghi hoàn), `resultAt` (lúc ghi nhận thu tiền);
- `ticketing`: `state` (`not-started`/`issuing`/`unknown`/`failed`/
  `ticketed`) và `documents` — chứng từ đã che `***last4`, chỉ có khi
  đã xuất vé.

`actions` luôn chứa `claim/note/sync/release` và chỉ **thêm** khi đủ
điều kiện + chế độ fake tương ứng đang bật (mặc định tắt: không có
action và endpoint vẫn `404` như route không tồn tại):

- `record-refund` — fake gateway bật, có giao dịch `PAID`/`LATE_PAID`
  còn số tiền có thể ghi hoàn, đơn chưa `TICKETED`;
- `issue-ticket` — `TICKETING_MODE=fake`, đủ điều kiện OTA-056 (đơn
  `HELD` không bị chặn, PNR đã xác nhận, hạn giữ còn, mọi chặng giữ đủ
  khách, giao dịch `PAID` đúng tổng đơn và chưa ghi hoàn) và không có
  lượt xuất vé đang `ISSUING`/`UNKNOWN`/`TICKETED`;
- `reconcile-ticketing` — `TICKETING_MODE=fake`, lượt mới nhất
  `UNKNOWN`.

`paymentTransactionId` / `attemptId` chỉ xuất hiện **kèm action tương
ứng** (`operations.payment.paymentTransactionId` cho ghi hoàn,
`operations.ticketing.paymentTransactionId` cho xuất vé — hai id có
thể khác nhau khi thu trùng — và `operations.ticketing.attemptId` cho
đối soát). Đánh giá rủi ro: đây là mã nội bộ của hệ thống, tự nó không
cấp quyền gì — mọi ghi vẫn qua xác thực nhân viên + phạm vi người phụ
trách/trưởng ca ở store, giao dịch/lượt của đơn khác trả `404` chung
chung, và id không dùng được ngoài các endpoint hỗ trợ đã xác thực.
Đổi lại nhân viên cần đúng id để ghi hoàn/xuất vé mà không phải đoán
giao dịch. Ngoài các id đó, phản hồi **không** chứa mã giao dịch phía
cổng thanh toán (`gatewayTransactionId`), `redirectUrl`, `evidenceRef`
thô của các lần ghi hoàn trước, PNR đầy đủ hay số chứng từ đầy đủ.

## Che dữ liệu

Mọi phản hồi đều đã che: PNR dạng `X***9`, liên hệ `a***@example.com`,
hành khách chỉ còn loại khách + tên đã che (`N*** V***`), chứng từ
`***last4`, **không** ngày sinh, không email/SĐT đầy đủ. Phản hồi còn
kèm `holdUntil`, `payBy` (hạn thanh toán; `null` khi đơn đang bị chặn
thanh toán, cùng quy tắc với view của khách) và `lastRetrievedAt` (lần
kiểm tra cuối với hãng; `null` = chưa từng đồng bộ) để console sắp xếp
theo hạn chót và hiển thị lần kiểm tra cuối.

## Quy tắc claim / ghi chú / sync / release / ghi hoàn / xuất vé

- Đơn chưa ai nhận: ai cũng claim được. Đã có người nhận: người đó
  claim lại thì giữ nguyên; nhân viên khác claim → `409 SUPPORT_CASE_CLAIMED`
  (mỗi ca chỉ một người nhận xử lý); trưởng ca (`support_lead`) claim →
  chuyển việc cho trưởng ca (reassign).
- Ghi chú, sync, release, ghi nhận hoàn, xuất vé, đối soát: chỉ người
  đang phụ trách hoặc trưởng ca, người khác → `403 SUPPORT_FORBIDDEN`
  (audit `DENIED`).
- Sync chỉ xếp hàng đọc lại trạng thái từ hãng bằng phiên của chính
  đơn; đang có một sync chờ thì trả lại sync đó, không xếp trùng.
  Đơn `DRAFT` (chưa gửi giữ chỗ) → `422 NOT_BOOKED`.
- Ghi nhận hoàn (OTA-055): chỉ ghi bằng chứng (`amountVnd`, `reason`,
  `evidenceRef` mã mờ đã loại dữ liệu nhạy cảm), **không chuyển
  tiền**; tổng ghi hoàn không vượt số đã thu, đủ 100% thì giao dịch
  thành `REFUNDED`; đơn đã `TICKETED` không ghi hoàn được. Bắt buộc
  `Idempotency-Key`: gửi lại cùng nội dung trả bản ghi cũ
  (`duplicate: true`), cùng key khác nội dung → `409`.
- Xuất vé giả (OTA-056): chỉ một người khởi tạo cho mỗi đơn; nhà cung
  cấp giả timeout/lỗi → lượt `UNKNOWN`, chặn khởi tạo lại cho tới khi
  đối soát chứng minh đã xuất (chứng từ đủ mọi khách × mọi chặng) hoặc
  chưa xuất (`FAILED`, mới được khởi tạo lượt mới). Bắt buộc
  `Idempotency-Key` như trên.
- **Không có thao tác đặt lại vé (re-book), thu tiền thật, hoàn tiền
  thật hay xuất vé thật ở bàn hỗ trợ** — không có route `book`,
  `actions` không bao giờ chứa `book`/`pay`; ghi hoàn chỉ ghi nhận và
  xuất vé là nhà cung cấp giả theo OTA-055/056. Đơn cần hỗ trợ đặc
  biệt (vd `SUPPORT_REVIEW`) xử lý ngoài hệ thống theo quy trình
  ngoại lệ, không đặt vé thay khách từ console.

## Nhật ký kiểm toán (audit)

Bảng `support_audit` ghi mọi thao tác: `SEARCH`, `VIEW`, `CLAIM`,
`REASSIGN`, `RELEASE`, `NOTE`, `SYNC`, `PAYMENT_RECONCILIATION`,
`PAYMENT_REFUND`, `TICKETING`, `TICKETING_RECONCILE`, lần bị từ chối
do phạm vi (`DENIED`, kèm thao tác đã thử) và xác thực thất bại
(`AUTH_DENIED`, actor `unknown`). Chi tiết audit chỉ chứa loại tiêu
chí, bản băm sha256 của mã đã tìm, số kết quả, id/độ dài ghi chú, id
giao dịch/lượt, số tiền + lý do hoàn — không bao giờ chứa mã đơn/PNR
gốc, liên hệ, nội dung ghi chú hay `evidenceRef` thô.

## Giao diện console FE (OTA-047, #48; vận hành OTA-060, #61)

- Route hash `#/ho-tro` (nút "Hỗ trợ nội bộ" trên header). Hash không
  chứa token: nhân viên nhập mã xác thực vào form, mã **chỉ giữ trong
  bộ nhớ** của trang (không localStorage/sessionStorage/cookie/URL);
  tải lại trang hoặc bấm "Đăng xuất (xoá mã xác thực)" là mất mã.
  Mọi lời gọi gửi `Authorization: Bearer <mã>` tới `/api/v1/support/*`,
  không dùng cookie khách/CSRF.
- Đăng nhập tải ngay hàng chờ mặc định `assignee=unassigned` (API cần
  ≥1 tiêu chí). Tab hàng chờ vận hành **Tất cả ca / Đã thu chưa xuất /
  Chênh lệch** (`aria-pressed`, kết hợp được với người phụ trách) cộng
  bộ lọc mã đơn/PNR khớp đúng, trạng thái, người phụ trách
  (`unassigned`/`me`/tất cả), khoảng ngày tạo — đúng 6 tiêu chí API
  cho phép. Danh sách sắp xếp phía FE theo hạn chót gần nhất trước
  (sớm hơn trong `payBy`/`holdUntil`; ca không hạn xuống cuối), kèm
  nhãn quá hạn/sắp tới hạn (≤2 giờ), **lần kiểm tra cuối**
  (`lastRetrievedAt`, hoặc "chưa kiểm tra với hãng"), nhãn tiền/vé
  (đã thu bao nhiêu, đã ghi hoàn bao nhiêu, chứng từ `***last4`) và
  lý do chênh lệch.
- Chi tiết ca: thông tin đã che, khối **Vận hành tiền / vé** (trạng
  thái tiền, đã thu / đã ghi hoàn / còn có thể ghi hoàn, trạng thái
  vé, chứng từ đã che, hàng chờ, lý do chênh lệch), chặng bay, dòng
  thời gian dựng chỉ từ mốc thời gian API trả (tạo đơn, ghi nhận thu
  tiền, chuyển hỗ trợ, kiểm tra cuối, hạn giữ/thanh toán, ghi chú —
  không bịa sự kiện), ghi chú (xem + thêm 1..2000 ký tự), và các thao
  tác theo `actions` API trả. Sau mỗi thao tác FE đọc lại chi tiết +
  danh sách để hiển thị đúng trạng thái máy chủ.
- Form **ghi bằng chứng hoàn** chỉ hiện khi máy chủ trả
  `record-refund`: số tiền (chữ số nguyên, không vượt số còn có thể
  ghi hoàn), lý do, mã bằng chứng (mã mờ, dặn rõ không ghi thông tin
  cá nhân), và ghi rõ **chỉ ghi nhận — không chuyển tiền**. Nút
  **Xuất vé giả** / **Đối soát xuất vé** chỉ hiện theo `actions` và
  luôn qua bước xác nhận trong trang nói rõ đây là vé giả của môi
  trường thử, không phải vé thật/BGT; `UNKNOWN` thì hướng đối soát,
  không xuất lại.
- `Idempotency-Key` sinh phía client cho mỗi lần gửi có chủ đích và
  giữ theo nội dung form: gửi lại cùng nội dung (bấm đúp, thử lại sau
  lỗi mạng) dùng lại key nên máy chủ không ghi trùng; sửa nội dung
  thì sinh key mới; thành công thì xoá key để lần ghi giống hệt tiếp
  theo là bản ghi mới. Key chỉ giữ trong bộ nhớ.
- FE chỉ render action trong allowlist
  `claim/note/sync/release/record-refund/issue-ticket/reconcile-ticketing`
  (action lạ trong payload bị loại bỏ) và chỉ khi máy chủ trả action
  đó; client API không có lời gọi thu tiền/đặt lại vé nào. Lỗi 401
  (mã sai/thu hồi → xoá mã, về form đăng nhập), 403 (ca của người
  khác), 409 (vừa bị nhận / đã có lượt xuất vé / trùng key khác nội
  dung), 503 (chưa cấu hình `SUPPORT_STAFF`), 422 (chưa đủ điều kiện
  ghi hoàn/xuất vé), 404 (không thấy đơn hoặc thao tác chưa bật),
  400 hiển thị thông báo tiếng Việt rõ, không bao giờ lộ mã xác thực.
  Thông báo kết quả dùng `aria-live` ngắn; mọi nút/ô nhập có nhãn và
  vùng chạm ≥44px theo chuẩn OTA-048.

## Giới hạn hiện tại

- Chưa có IdP/SSO thật: token tĩnh qua `SUPPORT_STAFF` trong kho bí
  mật; thu hồi token = sửa biến môi trường và khởi động lại API.
- Ghi chú không sửa/xoá được qua API (append-only).
- Danh sách tối đa 50 ca/lần lọc (giới hạn API), chưa có phân trang;
  phân loại hàng chờ chạy trước giới hạn này nên 50 ca trả về là 50 ca
  thuộc hàng chờ mới nhất. Đồng bộ là xếp hàng bất đồng bộ nên lần
  kiểm tra cuối cập nhật khi worker chạy xong và nhân viên tải lại
  chi tiết.
- Ghi hoàn và xuất vé chỉ hoạt động với fake gateway / nhà cung cấp
  vé giả (OTA-055/056); chưa có cổng thanh toán hay quyền xuất vé
  thật (OTA-045/051), nên mặc định các action này tắt và endpoint
  trả `404`.
