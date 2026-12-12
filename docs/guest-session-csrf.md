# Phiên khách, CSRF và kiểm soát origin (OTA-007, #8)

Khách chưa đăng nhập vẫn có một phiên để sở hữu tìm kiếm/báo giá/đơn
của mình. Mọi đối tượng đều thuộc về phiên tạo ra nó; phiên khác đọc
vào nhận 404 (không rò sự tồn tại).

## Cookie phiên

- Tên `ota_session`, giá trị `sessionId.chữ-ký` với chữ ký
  HMAC-SHA256 khóa bằng `SESSION_SECRET` (#110). Cookie không ký,
  bị sửa, hoặc ký bằng secret khác **không phải** phiên: POST bị
  403, `GET /api/v1/session` cấp phiên mới thay vì nhận id bị cấy
  (chống session fixation; biết `sessionId` thôi chưa đủ để dùng lại).
- Thuộc tính: `HttpOnly; Path=/; SameSite=Lax; Max-Age=30 ngày`.
  `Secure` bật khi request HTTPS (kể cả qua `X-Forwarded-Proto`) hoặc
  `COOKIE_SECURE=true`; demo HTTP nội bộ không có `Secure` để phiên
  không chết lặng. Không đặt `Domain` → cookie host-only.
- Hai giá trị `ota_session` khác nhau trong cùng request (cookie
  tossing từ subdomain anh em) bị coi như không có phiên — không
  nhận bất kỳ giá trị nào trong hai giá trị đó.
- Vòng đời: phiên không lưu phía máy chủ, sống tối đa 30 ngày theo
  cookie. Đổi `SESSION_SECRET` vô hiệu hoá ngay mọi cookie và CSRF
  token cũ (khách được cấp phiên mới ở lần `GET /session` kế tiếp;
  đơn cũ vẫn tra được bằng OTP theo OTA-040). Production thiếu
  `SESSION_SECRET` (kể cả viết `Production`/`PRODUCTION`) thì API
  từ chối khởi động thay vì ký bằng placeholder công khai.

## CSRF

- `GET /api/v1/session` trả `{ sessionId, csrfToken, serverTime }`
  kèm `Cache-Control: no-store`. Token là HMAC của `sessionId` khóa
  bằng `SESSION_SECRET` — xác định theo phiên, mọi instance API
  cùng secret đều kiểm được, không cần lưu trữ.
- Mọi POST dưới `/api/v1` phải gửi cookie phiên hợp lệ **và** header
  `x-csrf-token` khớp; thiếu/sai một trong hai → 403 `CSRF_FAILED`
  (action `REFRESH_SESSION`), không ghi gì. So sánh token dùng
  `timingSafeEqual`.
- Ngoại lệ duy nhất (không dùng cookie khách nên CSRF không áp):
  `/support/*` (bearer token nhân viên), `/payment-gateway/ipn`
  (chữ ký HMAC server-to-server, đúng đường dẫn), và
  `/analytics/events` (beacon ẩn danh, allowlist chặt + rate-limit).
  Đường dẫn gần giống nhưng không đúng mẫu vẫn bị chặn như thường.

## Kiểm soát origin (lớp thứ hai)

Trình duyệt luôn gửi `Origin` ở POST. Với POST dùng cookie:

- `Origin` có mặt mà hostname khác `Host`, là `null` (origin mờ),
  hỏng, hoặc scheme không phải http/https → 403 `CSRF_FAILED` kể cả
  khi token đúng.
- `Sec-Fetch-Site: cross-site` → 403.
- Không có `Origin` (client không phải trình duyệt) thì qua lớp này
  nhưng vẫn bắt buộc token đúng.

Giới hạn đã biết: chỉ so **hostname**, không so port, vì nginx web
chuyển `Host $host` (bỏ port công khai) trong khi `Origin` giữ port.
Token CSRF vẫn là lớp phòng thủ chính; kiểm soát origin chặn form
cross-site và POST từ subdomain anh em trước khi handler chạy.

## Kiểm chứng

`apps/api/test/session.test.ts`: cookie ký/sai phiên không đọc được
đơn của nạn nhân; thiếu/sai CSRF và token của phiên khác bị 403;
POST cross-origin/`Origin: null`/`Sec-Fetch-Site: cross-site` bị 403
dù token đúng; cookie trùng khác giá trị không được nhận; thuộc
tính cookie + `no-store`; production mọi cách viết đều đòi
`SESSION_SECRET`. Dữ liệu test là dữ liệu giả.
