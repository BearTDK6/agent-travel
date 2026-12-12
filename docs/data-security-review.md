# Biên bản rà soát dữ liệu & bảo mật — OTA-068 (#69)

Rà soát trên `main` tại thời điểm bắt đầu lượt (commit `ac5c314`):
khóa/secret, phân quyền, vòng đời dữ liệu (TTL), xác minh xóa trên
các kho (PostgreSQL, MongoDB sample, bộ nhớ trong tiến trình).
Biên bản này đã loại dữ liệu nhạy cảm: không secret, không PII/PNR/
OTP thật — mọi ví dụ trong test đều là dữ liệu giả.

## Khe hở phát hiện và đã vá trong lượt này

| # | Khe hở | Vá |
|---|--------|----|
| 1 | `PII_ENCRYPTION_KEY` chưa đặt ở production: API chỉ cảnh báo rồi mã hoá PII bằng khóa fallback **công khai trong source**; worker giải mã bằng khóa đó không cảnh báo. | API + worker fail-fast khi `NODE_ENV=production` mà thiếu khóa (`assertPiiKeyConfigured` lúc khởi động + trong đường mã hoá/giải mã). Compose truyền mặc định demo tường minh (= base64 của khóa fallback cũ) để volume demo cũ vẫn giải mã được; triển khai thật phải đặt khóa từ kho bí mật. |
| 2 | Cache khóa PII bị "đầu độc": đặt khóa sai độ dài → lần gọi đầu ném lỗi, lần gọi sau **âm thầm dùng lại khóa cũ** trong cache. | Chỉ cache khi khóa hợp lệ; khóa sai ném lỗi mọi lần. |
| 3 | `redactForLog` khớp tên trường chính xác: `supportToken`, `contactEmail`, `otpCode`, `clientSecret`, `api_key`, `destination`, `grant`, `cookie`… lọt qua; giá trị nhạy cảm dưới khóa vô hại (`detail`, `note`) cũng lọt. `redactText` chỉ che email + dãy ≥9 chữ số. | Chuẩn hoá tên khóa + hậu tố/mảnh nhạy cảm; mọi chuỗi đều qua `redactText` mở rộng (Bearer, `otp=…`, thẻ có dấu cách, SĐT +84 có dấu phân cách, `enc:v1:…`, link hành trình, URL kết nối kèm mật khẩu). |
| 4 | Log lỗi worker/Mongo/migrate in nguyên `err.message` (có thể chứa URL kết nối kèm mật khẩu); lỗi sender lưu nguyên vào `notification_outbox.last_error` (có thể echo địa chỉ/link hành trình). | `safeErrorMessage` (worker), `redactText` (samples/migrate), `scrubStoredError` trước khi lưu `last_error`. |
| 5 | Dữ liệu phù du hết hạn **không bao giờ bị xóa**: grant tra cứu, challenge (HMAC liên hệ/OTP), OTP outbox, search/quote (gắn session), notification terminal, heartbeat worker chết — chỉ hết hiệu lực sử dụng. InMemoryStore giữ OTP + địa chỉ dạng plaintext vô hạn. | Worker purge mỗi giờ (`apps/worker/src/retention.ts`, 1 transaction, thứ tự an toàn FK, chỉ log số lượng): grant hết hạn; OTP outbox hết hạn (không đụng hàng `SENDING`); challenge quá hạn + 15 phút ân hạn cửa sổ rate-limit; quote/search hết hạn >30 ngày và không được đơn nào tham chiếu; notification terminal >90 ngày; heartbeat >30 ngày (luôn giữ hàng mới nhất). InMemoryStore prune OTP/challenge/grant hết hạn khi tạo challenge mới. |

Test hồi quy: `apps/api/test/data-security.test.ts` (11 test) +
`apps/worker/test/retention.test.ts` (6 test). Trước khi vá:
6/11 test API fail đúng các khe hở 1–3, 5 (phân quyền/TTL đã đúng
từ trước nên pass); sau vá toàn bộ pass (số liệu thật ở comment
issue #69).

## Đã kiểm chứng đạt (không cần vá)

- **Khóa/session/CSRF:** cookie `ota_session` ký HMAC-SHA256,
  cookie giả/cấy không được nhận; POST khách cần session ký hợp lệ
  + `x-csrf-token` (403 nếu thiếu/sai); production thiếu
  `SESSION_SECRET` hoặc secret link hành trình → từ chối khởi động.
- **Phân quyền support:** chưa cấu hình `SUPPORT_STAFF` → 503;
  thiếu/sai bearer token → 401 (so sánh timing-safe, token ≥16 ký
  tự, cấu hình sai một dòng là tắt cả console); ghi theo phạm vi
  assignee, `support_lead` được thao tác mọi case, người khác →
  403 và bị audit `DENIED`. Tìm kiếm support chỉ nhận tiêu chí
  cho phép (không tra theo email/SĐT/tên), kết quả che PNR/tên.
- **TTL hết hiệu lực:** OTP tra cứu 5 phút (một lần, tối đa 5 lần
  thử, lỗi chung 401 chống liệt kê), grant đọc 15 phút gắn session,
  search cache 30 phút, quote 15 phút, phiên thanh toán 15 phút
  (và trước hạn giữ chỗ 10 phút), link hành trình mặc định 72 giờ
  (tối đa 720), sample provider 7 ngày (TTL index MongoDB).
- **At rest:** PII hành khách/liên hệ mã hoá AES-256-GCM `enc:v1:`
  trong PostgreSQL; OTP chỉ lưu HMAC, bản gửi đi mã hoá và bị xóa
  trắng sau gửi/hết hạn; grant chỉ lưu hash; chứng từ vé chỉ lưu
  hash + 4 ký tự cuối; audit/support log không chứa mã đơn thô
  (hash), nội dung note hay liên hệ.
- **Log truy cập:** một dòng JSON cố định (traceId/method/route/
  status/durationMs), không query/body; route chuẩn hoá che token
  link hành trình và UUID.

## Chưa chứng minh / cần quyết định (follow-up, không tự ý làm)

1. **Retention cho dữ liệu nghiệp vụ** — đơn hàng + PII, giao dịch/
   hoàn tiền, chứng từ vé, `order_events`, support case/note/audit,
   `idempotency_keys` hiện giữ vô hạn. Xóa/ẩn danh theo yêu cầu
   khách hàng chưa có đường thực hiện. Cần PO/pháp lý chốt thời
   hạn lưu (đối soát, thuế, tranh chấp) trước khi tự động xóa;
   purge lượt này cố ý không đụng các bảng đó.
2. **Xoay khóa PII** chưa có cơ chế (không key-id/version): đổi
   `PII_ENCRYPTION_KEY` làm dữ liệu cũ không giải mã được (fail
   closed). Cần kế hoạch re-encrypt/keyring trước khi bán thật.
   Tương tự `SESSION_SECRET`/`OTP_HASH_SECRET`/secret link hành
   trình: đổi là vô hiệu phiên/OTP/link đang sống (chấp nhận được,
   đã ghi trong `.env.example`); riêng secret IPN cổng thanh toán
   đã có cửa sổ xoay `PAYMENT_GATEWAY_SECRET_PREVIOUS` (OTA-064).
3. **Phiên khách không hết hạn phía server:** cookie `Max-Age` 30
   ngày nhưng chữ ký không có hạn/thu hồi — ai giữ cookie là giữ
   quyền xem đơn của phiên đó. Cân nhắc hạn ký + xoay phiên khi có
   tài khoản thật.
4. **`GET /api/v1/observability` không xác thực** (số liệu route/
   quota/sức khỏe worker, không có dữ liệu khách). Tài liệu
   `docs/observability.md` đã yêu cầu giới hạn mạng ở
   staging/production; chưa ép xác thực trong code để không phá
   hợp đồng vận hành hiện tại.
5. **Support note là plaintext** do nhân viên nhập — có thể chứa
   PII nếu nhân viên dán vào; chưa có quét/che tự động hay xóa.
6. **Hiệu năng purge trên bảng lớn chưa đo** (chưa có index riêng
   cho cột hết hạn của challenge/grant — quy mô demo nhỏ, xem lại
   khi dữ liệu lớn). Purge đã chạy trên PostgreSQL thật ở QA #129
   (seed hết hạn/còn hạn, xóa đúng 7 nhóm, không đụng
   orders/support/audit/order_events, chạy lại idempotent).
7. Backup chứa toàn bộ PII đã mã hoá + khóa nằm ngoài backup;
   khôi phục/xóa backup theo `scripts/backup-db.sh` (giữ
   `BACKUP_KEEP` bản) — chưa diễn tập xóa backup trong lượt này.

## Bổ sung QA độc lập #129 (2026-12-12)

QA đối kháng tìm thêm khe hở redact và đã vá trong lượt QA:
`redactForLog` lọt `secretKey`/`accessKey`/`encryptionKey`/
`passwordHash`/`verificationCode`/`cvvCode`/`pinCode`/
`passengerName` (và các khóa `*Name` cá nhân khác, trừ
`brandName`/`fileName`)/`dobValue`/`authHeader`/`sessionCookie`/
`refreshTokenValue`/`privateKeyPem`; `redactText` lọt
`OTP 654321` không dấu phân cách, `pin=…`, `secretKey=…`; scrub
phía worker (`scrubStoredError`/`safeErrorMessage`) yếu hơn API —
lọt thẻ/SĐT có dấu phân cách và `enc:v1:` ở log lỗi. Đã mở rộng
mảnh/hậu tố nhạy cảm + nhãn text, worker dùng chung một hàm scrub,
kèm test hồi quy ở `data-security.test.ts` + `retention.test.ts`.
Các mục "cần quyết định" 1–5, 7 ở trên vẫn còn đúng.
