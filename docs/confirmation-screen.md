# Màn xác nhận và nhận chứng từ (OTA-059, #60)

Màn đơn (phiên chủ đơn) và màn tra cứu OTP (chỉ đọc) cùng đọc một
`confirmation` summary do **server suy ra** — FE không suy trạng thái
từ URL quay lại/query param, không tạo liên kết công khai.

## Contract

`Order.confirmation` và `OrderLookupOrderView.confirmation`
(`OrderConfirmationSummary`, packages/contracts):

| Trường | Ý nghĩa |
|---|---|
| `stage` | `awaiting-payment` · `payment-received` (tiền về, chờ xuất) · `ticketing` (đang xuất, gồm UNKNOWN chưa chứng minh) · `ticketed` (đã có vé) · `refund-processing` (hoàn một phần đã ghi nhận) · `refunded` (hoàn đủ) · `late-payment-support` (tiền về muộn, hỗ trợ đối soát) |
| `payment` | Tóm tắt giao dịch mới nhất tối thiểu kiểu OTA-058 (trạng thái/số tiền/hạn/thời điểm ghi nhận) hoặc `null` |
| `refundedTotalVnd` | Tổng hoàn đã ghi nhận cho đơn (VND nguyên) |
| `ticketingStatus` | `not-started` · `processing` · `unknown` · `ticketed` · `failed` |
| `documents` | Chứng từ che `***last4` theo từng khách × từng chặng; **chỉ** khi `ticketed`, ngược lại `[]` |

Thứ tự ưu tiên khi suy stage (apps/api/src/app.ts
`confirmationSummary`): hoàn đã ghi nhận > đã có vé > đang xuất >
tiền về > tiền về muộn > chờ thanh toán. Attempt xuất vé `FAILED`
mà tiền đã về thì đọc là `payment-received` (hỗ trợ xuất lại, khách
không thanh toán lại).

Không bao giờ có trong summary: redirect cổng, mã giao dịch cổng,
`evidenceRef`/người ghi hoàn, attempt id, token/link hành trình.
Link hành trình ký HMAC chỉ đi qua kênh liên hệ đã đăng ký
(OTA-057); màn này chỉ nói chứng từ được gửi qua kênh đó.

## FE

- `confirmationView`/`confirmationDocumentRows` (apps/web/src/logic.ts)
  là logic thuần: nhãn, câu giải thích, bước tiến trình
  (Giữ chỗ → Tiền về → Xuất vé → Đã có vé, thêm Hoàn tiền khi có
  hoàn), có poll hay không, ghép chứng từ theo chặng × khách.
- Panel hiện khi stage khác `awaiting-payment` (lúc chờ thanh toán
  là việc của PaymentBox OTA-058); khi panel hiện thì PaymentBox
  ẩn để không trùng/không mời thanh toán lại. Payload cũ thiếu
  `confirmation` thì panel ẩn, hành vi cũ giữ nguyên.
- Poll đọc-only (GET đơn, backoff OTA-035, tối đa ~5 phút) khi stage
  còn tự đổi được: `payment-received`, `ticketing`,
  `refund-processing`, `late-payment-support`. Stage cuối
  (`ticketed`, `refunded`) không poll; nút "Tải lại trạng thái" và
  hết hạn quyền tra cứu OTP giữ nguyên hành vi cũ.
- A11y: chỉ nhãn trạng thái ngắn nằm trong `aria-live` (role=status);
  bước/số tiền/chứng từ là text tĩnh, không countdown trong live
  region. Thương hiệu/kênh hỗ trợ lấy từ SystemConfig.
- Hoàn tiền là **ghi nhận** (OTA-055 `recordedOnly`): copy là "đang
  xử lý hoàn", không khẳng định tiền đã về tài khoản.

## Giới hạn

Dữ liệu giả + cổng/provider giả; chưa cổng thanh toán/đại lý/BGT
thật (OTA-051), chưa void/hủy vé, chưa kiểm chứng trình duyệt thật
và Docker/compose trên VM (QA kiểm chứng độc lập).
