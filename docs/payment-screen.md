# OTA-058 — Màn hình thanh toán cho khách (cờ tắt mặc định, chưa thu tiền thật)

Trạng thái: **chưa thu tiền thật.** Chưa có hợp đồng/sandbox cổng thanh
toán và PO chưa chốt phương án thu tiền (OTA-045, OTA-051), nên màn
hình này chỉ nối FE vào khung giao dịch cổng giả đã có (OTA-053 tạo
giao dịch, OTA-054 IPN, OTA-055 đối soát/hoàn) và thêm một endpoint
đọc trạng thái tối thiểu. Không đặt vé thật, không thu tiền thật,
không xuất vé thật.

## Cờ thanh toán (fail closed)

- `SystemConfig.featureFlags.payment` mặc định **tắt**, và API vẫn ép
  tắt khi chưa `PAYMENT_TICKETING_CAPABILITY=verified` (guard
  OTA-045). Cờ tắt: màn hình đơn giữ nút disabled kèm ghi chú demo
  như trước, **không gọi** `POST .../payment-transactions`.
- Cờ chỉ chặn **mở phiên mới**. Kết quả máy chủ đã ghi nhận (PAID,
  LATE_PAID, REFUNDED, phiên OPEN còn hạn) vẫn hiển thị dù cờ tắt —
  cờ không bao giờ giấu một kết quả đã ghi nhận.
- Cờ bật + đơn HELD đã xác nhận đầy đủ + không bị chặn
  (OTA-043/044) mới có nút mở phiên. Đơn bị chặn không có hành động
  thanh toán nào.

## Endpoint đọc trạng thái (mới)

`GET /api/v1/orders/:orderId/payment-status` — session khách sở hữu
đơn; sai session trả `404` y hệt đơn không tồn tại, không lộ đơn.

- **Không cần chế độ cổng thanh toán để đọc**: endpoint chỉ báo cáo
  kết quả đã được IPN/đối soát xác minh ghi nhận, nên khách luôn
  kiểm tra được (cờ tắt, mất tab, vừa quay lại từ cổng) mà không mở
  thêm đường tiền nào. Tạo giao dịch vẫn cần `PAYMENT_GATEWAY_MODE=fake`
  như OTA-053.
- Trả giao dịch **mới nhất** của đơn, tối thiểu:
  `{ status, amountVnd, currency, expiresAt, resultAt, serverTime }`.
  Chưa từng mở giao dịch: `status: null` (các trường còn lại null,
  trừ `serverTime`).
- **Không bao giờ** trả `redirectUrl`, `gatewayTransactionId` hay
  `paymentTransactionId`. Link cổng chỉ được cấp qua POST tạo/tái sử
  dụng giao dịch; mã tham chiếu cổng ở lại phía máy chủ.
- Giao dịch `OPEN` đã quá `expiresAt` đọc ra `EXPIRED` (suy ra khi
  đọc, **không ghi DB** — POST mở phiên tiếp theo mới quét và thay
  thế như OTA-053).
- `serverTime` để FE đếm ngược theo giờ máy chủ, không theo đồng hồ
  thiết bị. FE cũng ghi nhận lệch giờ từ `GET /api/v1/session`
  (`api.serverNowMs()`, fallback giờ thiết bị khi chưa học được).

Tra cứu OTP (`GET /api/v1/order-lookup/order`) thêm
`paymentStatus` cùng dạng tối thiểu trên (hoặc `null`): chỉ đọc,
`actions` vẫn `[]`, không có nút thanh toán ở màn hình tra cứu.

## Luồng trên màn hình đơn

1. Mở màn hình: đọc `payment-status` một lần. Phiên `OPEN` còn hạn
   (mất tab, tải lại trang) hiển thị lại kèm số tiền máy chủ ghi
   nhận và đếm ngược tới `expiresAt` theo giờ máy chủ (tick 1 giây,
   ngoài vùng `aria-live` như OTA-048). Endpoint đọc không có link
   cổng nên có nút **"Lấy lại link thanh toán"** — POST tái sử dụng
   trả đúng giao dịch OPEN đó kèm `redirectUrl`, không tạo phiên
   thứ hai.
2. Chưa có giao dịch: nút **"Mở phiên thanh toán"** gửi POST body
   rỗng `{}` — số tiền luôn là tổng snapshot phía máy chủ, FE không
   gửi số tiền. Lỗi `422` (chưa đủ điều kiện) hiển thị nguyên thông
   điệp máy chủ.
3. Link cổng chỉ hiển thị khi qua `validateGatewayRedirect`: chỉ
   `https`, không nhúng thông tin đăng nhập, hostname không kết
   thúc `.invalid`. Cổng giả `.invalid` (OTA-053) được ghi rõ là
   cổng giả demo và **không điều hướng**; link không hợp lệ khác
   cũng không được gắn.
4. Hết hạn phiên: thông báo rõ + nút mở lại. `FAILED`: cho mở phiên
   mới. `PAID`: "Đã ghi nhận thanh toán, chờ xuất vé" — xuất vé là
   quy trình riêng (OTA-056), màn hình này không xuất vé.
   `LATE_PAID`/`REFUNDED`: hướng khách tới kênh hỗ trợ lấy từ
   SystemConfig (không hard-code thương hiệu/phí/kênh).

## Không bao giờ báo thành công theo URL

URL quay lại từ cổng (`#/don-hang/<id>?payment=success`) chỉ là
**gợi ý đối soát**: FE bóc query khỏi mã đơn, vào trạng thái chờ đối
soát và poll `payment-status` mỗi ~3 giây, tối đa ~2 phút, dừng khi
máy chủ trả `PAID`/`FAILED`/`LATE_PAID`/`REFUNDED`/`EXPIRED`. Nút
**"Tôi đã thanh toán — kiểm tra đối soát"** làm đúng việc đó. Chỉ
`PAID` do máy chủ trả mới được báo đã ghi nhận; hết cửa sổ poll mà
chưa có kết quả thì báo chưa ghi nhận, dặn không thanh toán lại và
liên hệ hỗ trợ kèm mã đơn. Poll chỉ đọc — không mở phiên, không đặt
lại, không thu tiền.

## Giới hạn

- Cổng hiện tại là cổng giả `.invalid`: không có trang thu tiền
  thật để chuyển tới, IPN/đối soát là đường duy nhất ghi nhận kết
  quả trong test/demo. Cổng thật chờ OTA-051 (quyết định PO) +
  hợp đồng/sandbox được duyệt; khi đó `validateGatewayRedirect` và
  luồng poll giữ nguyên, chỉ `redirectUrl` thành URL thật.
- Màn hình không tự xuất vé sau PAID, không hoàn tiền, không sửa
  được đơn bị chặn — các việc đó thuộc OTA-055/056 và quy trình hỗ
  trợ.
