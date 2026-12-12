# Tra cứu đơn bằng mã và OTP (OTA-040, TC-26/TC-27)

Khách đổi thiết bị/mất phiên vẫn xem được đơn: nhập **mã đơn hoặc PNR**
kèm **email/SĐT liên hệ** trên đơn, nhận OTP, đổi lấy quyền đọc giới hạn.

## API

| Bước | Endpoint | Ghi chú |
|---|---|---|
| 1. Yêu cầu OTP | `POST /api/v1/order-lookup/challenges` `{code, contact}` | Luôn `202 {challengeId, expiresAt, message}` |
| 2. Xác minh | `POST /api/v1/order-lookup/verify` `{challengeId, otp}` | Đúng: `{grant, expiresAt, scope:"ORDER_READ", orderCode}`; sai: `401 LOOKUP_FAILED` chung |
| 3. Đọc đơn | `GET /api/v1/order-lookup/order` header `x-lookup-grant` | Hết quyền/sai: `401 LOOKUP_GRANT_INVALID` |

Cả hai POST vẫn cần phiên khách + CSRF như mọi POST khác (OTA-007); quyền
đọc gắn với phiên thiết bị đã nhập OTP.

## Chống dò (nghiệm thu)

- Bước 1 trả **cùng một dạng** dù mã/liên hệ đúng, sai, không tồn tại,
  mã trùng nhiều đơn, đầu vào sai định dạng, hay vượt giới hạn gửi.
  Chỉ khi mã + liên hệ khớp **đúng 1 đơn** mới có OTP được gửi; khớp 0
  hoặc ≥2 (trùng PNR/mã) đều không gửi và không lộ đơn khác.
- Thử thách "mồi" (decoy, `order_id` NULL) vẫn được lưu cho ca không
  khớp, nên bước 2 thất bại giống hệt OTP sai.
- OTP 6 số, hạn 5 phút, tối đa 5 lần thử, dùng 1 lần (tiêu thụ nguyên
  tử trong transaction), gửi lại thì OTP cũ mất hiệu lực. Giới hạn gửi:
  3 thử thách/15 phút cho cùng mã+liên hệ, 10/15 phút cho cùng phiên,
  và từ OTA-049 thêm 30/15 phút cho cùng IP khách (chống dội OTP qua
  nhiều đơn/liên hệ bằng cách xoay phiên) — vượt giới hạn vẫn trả 202
  chung, chỉ là không gửi nữa. Bước thử OTP cũng bị giới hạn
  60 lần/15 phút/IP, vượt thì vẫn 401 chung như OTP sai (xem
  `docs/observability.md`).
- OTP không bao giờ nằm trong phản hồi API hay log; bảng thử thách chỉ
  giữ bản băm HMAC (`OTP_HASH_SECRET`, mặc định `SESSION_SECRET`).

## Quyền đọc giới hạn

Đúng OTP cấp token ngẫu nhiên hạn 15 phút, server chỉ lưu bản băm, phạm
vi đúng 1 đơn, chỉ đọc: trạng thái, hành trình, tổng tiền, hạn giữ/thanh
toán, tên khách (không ngày sinh), liên hệ đã che (`a***@example.com`),
`actions: []`. Không giữ chỗ/thanh toán/đọc lại hãng bằng quyền này —
các thao tác đó vẫn thuộc phiên sở hữu đơn.

## Gửi OTP — giới hạn hiện tại

Chưa có nhà cung cấp email/SMS thật. Mặc định OTP vào hàng đợi
`order_lookup_otp_outbox` (đích + OTP mã hoá bằng khóa PII, hạn 5 phút)
để OTA-041/kênh thật gửi rồi xoá; hàng quá hạn không được gửi. Khi nối
kênh thật, cắm `OtpSender` vào `createApp` hoặc để worker đọc hàng đợi —
hợp đồng API không đổi. Demo fake vì vậy chưa tự gửi được OTP ra ngoài;
kiểm thử dùng sender bắt OTP trong bộ nhớ + probe đọc hàng đợi đã mã hoá.

## Giao diện tra cứu (OTA-046)

Màn hình `#/tra-cuu` (nút "Tra cứu đơn" ở header): nhập mã đơn/PNR +
email/SĐT → nhập OTP 6 số → xem đơn chỉ đọc (trạng thái, hành trình,
tổng tiền, hạn giữ, khách không ngày sinh, liên hệ đã che, cảnh báo
PARTIAL/đổi giờ/chênh giá nếu có). Không có nút thanh toán/giữ chỗ
trong luồng này.

- Thông báo "đã gửi" và lỗi OTP dùng **một câu chung** cho mọi trường
  hợp (khớp/không khớp/sai OTP/hết hạn/quá số lần thử) — giao diện
  không xác nhận đơn có tồn tại hay không.
- Gửi lại OTP: chờ 30 giây lần đầu, 60 giây lần sau, tối đa 3 lần gửi
  trong một lượt tra cứu (khớp giới hạn server 3/15 phút); gửi lại làm
  OTP cũ mất hiệu lực. Hết hạn OTP thì màn hình báo hết hiệu lực và
  cho gửi lại theo cùng giới hạn.
- Quyền xem (grant) + OTP chỉ giữ trong bộ nhớ trang, không lưu
  localStorage, không nằm trên URL. Hết 15 phút hoặc API trả
  `401 LOOKUP_GRANT_INVALID` thì đơn bị xoá khỏi màn hình, quay về
  bước nhập mã với thông báo hết quyền.
