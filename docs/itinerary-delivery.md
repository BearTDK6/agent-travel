# OTA-057 — Cấp hành trình và thông báo vé (TC-38)

Trạng thái: **chưa có nhà cung cấp email thật, chưa vé thật.**
`NOTIFY_MODE=fake` như OTA-041: worker chỉ log `kind` + địa chỉ đã
che, không gửi thư thật. Vé vẫn là vé giả của OTA-056 (mặc định
tắt, chỉ dev/test). Tài liệu này mô tả máy trạng thái + quyền truy
cập đã kiểm chứng bằng test; nhà cung cấp thật sau này chỉ cần
implement `NotificationSender` như cũ. Không gọi BGT/Airdata,
không secret/PII/PNR thật; mọi ví dụ là dữ liệu giả.

Điều kiện nghiệm thu gốc: *"Đã thu chưa có vé không gửi thư vé,
quyền hết hạn từ chối tải"* — đường dẫn có kiểm tra quyền và
chống gửi trùng theo phiên bản vé.

## Phiên bản vé

**Phiên bản vé = attempt `TICKETED` đã xác minh chứng từ**
(`ticketing_attempts.id`, OTA-056). Mọi cơ chế chống trùng và
kiểm tra quyền đều khóa theo phiên bản này:

- `dedupe_key = order:{orderId}:TICKET_ISSUED:{attemptId}` trong
  `notification_outbox` (UNIQUE, OTA-041).
- Token đường dẫn chứa `attemptId`; chỉ phiên bản hiện hành
  (attempt `TICKETED` mới nhất của đơn) mới tải được.
- Sau này đổi/void + xuất lại tạo attempt mới → phiên bản mới
  được đúng một hàng thông báo mới, link của phiên bản cũ bị từ
  chối. (Luồng void/xuất lại thuộc OTA sau; hiện tại một đơn chỉ
  có tối đa một attempt `TICKETED`.)

## Xếp hàng thông báo vé — cùng transaction, đúng một lần

Khi đơn chuyển `TICKETED` — cả đường khởi tạo (`issue`) lẫn đối
chiếu (`reconcile`) của OTA-056, tức mọi đường qua
`store.completeTicketing` — hàng `TICKET_ISSUED` được xếp vào
`notification_outbox` **cùng transaction/unit-of-work** với chuyển
trạng thái + event `TICKETING_TICKETED`: đơn đã commit không bao
giờ thiếu thư vé, rollback không để lại hàng mồ côi.

- **Đã thu chưa có vé không gửi thư vé:** đơn `PAID` nhưng còn
  `HELD`/`UNKNOWN`/`FAILED`/bị chặn không bao giờ có hàng
  `TICKET_ISSUED` — chỉ chuyển `TICKETED` đã xác minh chứng từ
  mới xếp hàng. Claim/timeout/từ chối của OTA-056 không xếp gì.
- **Chống trùng:** replay cùng Idempotency-Key, reconcile trùng,
  worker restart đều chạm cùng `dedupe_key` → không hàng thứ hai
  cho cùng phiên bản. Đường duplicate của `completeTicketing`
  vẫn "ensure" hàng (dedupe chặn trùng) nên đơn xuất vé trước
  OTA-057 được bổ sung hàng khi đối chiếu lại, miễn đơn còn
  `TICKETED`.
- Payload chỉ chứa dữ liệu đã che như OTA-041 (mã đơn che, tuyến,
  giờ khởi hành, tổng tiền) + `attemptId` + chứng từ che
  `***last4`. Không PNR, không email/SĐT, không tên khách, không
  số vé đầy đủ (không có trong DB). Địa chỉ nhận copy dạng mã
  hoá `enc:v1:` từ contact, xoá sau gửi/skip/fail hẳn. Không có
  email liên hệ → không xếp hàng (như OTA-041).
- Không thêm bảng/cột: `kind` là TEXT, `dedupe_key` đã UNIQUE.
  Restore drill (OTA-052) vì vậy không đổi: hàng `TICKET_ISSUED`
  còn `PENDING` trong bản sao lưu bị quarantine `SKIPPED` + xoá
  địa chỉ như mọi kind khác, và bản sao lưu cũ (trước OTA-057)
  diễn tập bình thường.

## Đường dẫn hành trình — token ký, sinh lúc gửi

Token **sinh lúc gửi** bởi worker, **không bao giờ lưu trữ**:
không nằm trong payload/dedupe_key của outbox, không trong
event/audit, không trong log (access log ghi route pattern
`/api/v1/itinerary/:token`; sender giả chỉ log kind + địa chỉ
che). Nơi duy nhất token thô tồn tại là nội dung thư giao cho
seam sender và link của khách. Lộ outbox/bản sao lưu không cho
ra link dùng được. Đây là lý do chọn sinh-lúc-gửi thay vì lưu
token mã hoá trong payload: không có bản sao nào để xoá/quên xoá.

Định dạng: `v1.<orderId>.<attemptId>.<expSeconds>.<sig>` với
`sig = HMAC-SHA256(secret, "itinerary:v1:<orderId>:<attemptId>:<exp>")`,
so sánh timing-safe khi kiểm tra. Link trong thư:
`{ITINERARY_LINK_BASE_URL}/api/v1/itinerary/<token>` (chưa đặt
base URL thì thư chứa đường dẫn tương đối — triển khai thật phải
đặt để khách bấm được từ hộp thư).

- Secret: `ITINERARY_LINK_SECRET`, chưa đặt thì dùng
  `SESSION_SECRET` (như `OTP_HASH_SECRET` của OTA-040, có tiền tố
  mục đích để tách miền). **Production thiếu cả hai → API và
  worker fail-fast lúc khởi động**, không ký bằng placeholder
  dev. Ngoài production dùng placeholder dev như `session.ts`.
  API và worker phải cùng secret (compose đã truyền cả hai biến
  cho cả hai service); lệch secret → link bị 404 chung chung
  (fail closed, không lộ hành trình). Đổi secret làm link đã gửi
  hết hiệu lực.
- Hạn dùng: `ITINERARY_LINK_TTL_HOURS`, mặc định **72 giờ**,
  giới hạn 1..720; giá trị sai → fail-fast. Mỗi lần gửi (kể cả
  retry của cùng một hàng) sinh hạn mới từ thời điểm gửi; dedupe
  vẫn đảm bảo một hàng/phiên bản. Lưu ý giới hạn của outbox:
  nếu nhà cung cấp đã gửi nhưng báo lỗi, retry có thể gửi thư
  thứ hai với link khác — cả hai cùng phiên bản, cùng hết hạn
  theo hạn của mình (như mọi thông báo OTA-041).

## Tải hành trình — `GET /api/v1/itinerary/:token`

Không cần session khách/OTP: token là quyền, khóa đúng một đơn +
một phiên bản + hạn dùng. Phản hồi kèm `Cache-Control: no-store`
và `Referrer-Policy: no-referrer`.

| Trường hợp | Kết quả |
| --- | --- |
| Token hợp lệ, chưa hết hạn, đơn còn `TICKETED`, đúng phiên bản hiện hành | `200` hành trình |
| Chữ ký đúng nhưng hết hạn | `410 ITINERARY_LINK_EXPIRED` (khách đã chứng minh cầm link; hướng dẫn tra cứu OTP/liên hệ hỗ trợ) |
| Sai chữ ký/định dạng, sai phiên bản (đã bị thay), đơn không còn `TICKETED`, đơn không tồn tại | `404 NOT_FOUND` chung chung, cùng một thông điệp — không liệt kê được |

Nội dung `200`: mã đơn đã che, trạng thái, thương hiệu/kênh hỗ
trợ từ `SystemConfig` (không hard-code), tổng tiền VND, hạn của
link, khách (loại + tên che kiểu `N*** V***`, không ngày sinh),
từng chặng (hướng, tuyến, giờ khởi hành/đến, hãng/số hiệu cho
chặng đi, PNR che `F***N`, chứng từ `***last4` theo khách).
Không số vé đầy đủ, không PNR đầy đủ, không email/SĐT. Đơn đã thu
tiền qua QR hãng/agency (`providerPaymentStatus` PAID-like) kèm
`cancelRefundNotice`: tiền do hãng/agency giữ, hủy/hoàn thủ công
qua agency theo điều kiện gói cước, không tự động, không cam kết
số tiền/thời gian (OTA-171 #347, khớp web #341/email #345); tiền
cổng thuần thì trường này `null`. Khi agency đã ghi nhận hoàn thủ
công (OTA-171 #353, cùng derivation #349/#351), payload kèm
`agencyRefundedTotalVnd` + `agencyRefundNotice`: một phần ghi số đã
ghi nhận và phần còn lại vẫn thủ công; đủ số agency giữ thì ghi đã
hoàn đủ và cảnh báo không dựa vào hành trình này để làm thủ tục bay
(notice hủy/hoàn lúc đó là `null`); chưa ghi nhận/tiền cổng thuần
thì `0`/`null`, không bao giờ lộ `evidenceRef`. Chặng về
không có số hiệu/giờ đến trong snapshot đơn nên trả `null`,
không bịa từ chặng đi.

## Worker lúc gửi — kiểm tra lại, lỗi gửi không đổi đơn

Trước khi gửi, worker kiểm tra lại: đơn còn `TICKETED` **và**
`payload.attemptId` khớp attempt `TICKETED` hiện hành; ngược lại
`SKIPPED` kèm lý do (`order is …, not TICKETED` /
`ticket version superseded`) và xoá địa chỉ mã hoá. Thiếu dữ
liệu phiên bản cũng skip (fail closed). Mẫu thư không có link
sinh-lúc-gửi thì lỗi rõ ràng thay vì gửi thư vé không link.

Lỗi gửi (kể cả lỗi sinh link do thiếu secret) chỉ cập nhật hàng
outbox theo retry/backoff OTA-041 (30s→240s, tối đa 5 lần rồi
`FAILED`, xoá địa chỉ); **không bao giờ ghi vào `orders`** —
đơn giữ nguyên `TICKETED`.

## Chưa làm / giới hạn

- Chưa kiểm chứng nhà cung cấp email/SMS thật (needs:external):
  mẫu HTML, bounce/open, unsubscribe, kênh SMS cho thư vé vẫn
  chờ nhà cung cấp/PO như OTA-041. `NOTIFY_MODE` khác `fake` vẫn
  báo lỗi rõ ràng.
- Chưa có FE trang hành trình: endpoint trả JSON; link trong thư
  trỏ thẳng API. Khi có FE, link nên trỏ trang web rồi gọi API.
- Chưa có rate-limit riêng cho endpoint tải (token HMAC không
  đoán được, lỗi là 404 chung chung; cân nhắc khi mở thật cùng
  OTA-049). Chưa có thu hồi link chủ động ngoài đổi secret /
  hết hạn / đổi phiên bản vé.
- Gửi lại thư vé thủ công (khách mất thư) chưa có endpoint:
  hàng đã `SENT`/`SKIPPED`/`FAILED` giữ nguyên dấu vết; ops xếp
  hàng lại cần cơ chế riêng khi có kênh gửi thật (địa chỉ đã bị
  xoá sau khi gửi xong). Khách vẫn tra cứu đơn bằng OTP
  (OTA-040) được.
- Void/đổi vé sau xuất thuộc OTA sau; khi có, phiên bản mới tự
  nhiên vô hiệu link cũ theo cơ chế attempt ở trên.

Test: `apps/api/test/itinerary-delivery.test.ts` (PAID-chưa-vé
không xếp, UNKNOWN/FAILED không xếp, TICKETED đúng 1 hàng +
replay/reconcile không trùng, payload không token/PNR/số vé đầy
đủ, link hợp lệ tải được không session + nội dung che + token
không vào access log, hết hạn 410, sai chữ ký/sai phiên
bản/đơn chưa vé 404 chung chung, secret/TTL fail-closed ở
production) và `apps/worker/test/notify.test.ts` mục
`TICKET_ISSUED` (guard lúc gửi, mẫu thư + link bắt buộc, token
đúng định dạng HMAC phía API, gửi thành công token không vào
log/outbox, skip khi không còn TICKETED/sai phiên bản, lỗi gửi
retry không đụng đơn).
