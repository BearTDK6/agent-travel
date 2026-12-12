# OTA-061 — Kiểm thử cổng thanh toán (cổng giả)

Trạng thái: **QA trên cổng giả đạt; chưa kiểm chứng cổng thật.**
Chưa có hợp đồng/sandbox cổng thanh toán (needs:external, OTA-051 chưa
chốt phương án thu tiền) nên không gọi cổng thật, không thu/hoàn tiền
thật. Mọi dữ liệu kiểm thử là dữ liệu giả.

Bằng chứng chạy được: `apps/api/test/payment-gateway-qa.test.ts`
(8 kịch bản ma trận), bổ sung cho test OTA-053/054/055/058 hiện có
(`payment-transaction`, `payment-ipn`, `payment-reconciliation`,
`payment-status`, `payment-screen`).

## Ma trận mô phỏng IPN

| Kịch bản | Kết quả ghi nhận | Phân loại phần dư/lỗi |
|---|---|---|
| IPN PAID đến trước khi khách quay lại (return URL) | Đúng 1 giao dịch `PAID`, 1 event `PAYMENT_TRANSACTION_PAID`, đơn vẫn `HELD` | Return URL `404`, không đổi trạng thái; lặp y hệt → `duplicate:true`; PAID thứ hai mã gateway khác và FAILED sau PAID → `409 PAYMENT_IPN_CONFLICT`, không lật trạng thái |
| Sai số tiền (thừa/thiếu 1 VND), sai tiền tệ, sai chữ ký, sai merchant, giao dịch không tồn tại | Không ghi gì, giao dịch vẫn `OPEN` | Cùng một `400 PAYMENT_IPN_REJECTED` (code/message giống hệt, không lộ mã giao dịch/số tiền kỳ vọng); IPN đúng sau đó vẫn ghi đúng 1 lần |
| IPN bị mất | Giao dịch vẫn `OPEN`, màn trạng thái không báo đã trả | Truy vấn đối soát ký đúng (source `QUERY`) ghi đúng 1 lần; IPN đến muộn sau đó → duplicate; FAILED → `409` |
| Báo lặp đồng thời (10 callback giống hệt) | Đúng 1 lần hiệu ứng, 1 event | 1 phản hồi `duplicate:false`, 9 phản hồi `duplicate:true` |
| IPN đến sau hết hạn | FAILED muộn: không ghi gì. PAID muộn: `LATE_PAID` + 1 event `PAYMENT_LATE_PAID` + ca hỗ trợ chưa gán, đơn vẫn `HELD` (không xuất vé) | Lặp PAID muộn → duplicate; PAID muộn thứ hai mã khác → `409`; ghi hoàn vượt số đã ghi → `422` không ghi, hoàn đủ 100% → `REFUNDED` (`recordedOnly`, không chuyển tiền thật) |
| Mã gateway tái sử dụng cho đơn khác | Đơn thứ hai vẫn `OPEN` | `400 PAYMENT_IPN_REJECTED`; đơn thứ hai ghi bằng mã riêng đúng 1 lần |
| FAILED rồi khách trả lại | Giao dịch mới là giao dịch `PAID` duy nhất | Giao dịch cũ giữ `FAILED`, lặp duplicate, PAID trên giao dịch cũ → `409` |
| Cổng tắt (mặc định) | Không ghi gì | IPN ký đúng vẫn `404` như đường dẫn không tồn tại |

Kết luận nghiệm thu (phần cổng giả): ghi nhận đúng một giao dịch hợp
lệ cho mỗi lần thanh toán; mọi khoản báo dư/trùng/muộn/sai đều được
phân loại (duplicate / conflict / `LATE_PAID` + ca hỗ trợ / từ chối
chung / trần hoàn) thay vì ghi giao dịch hợp lệ thứ hai.

## Chưa kiểm chứng (cần cổng thật)

- Định dạng payload/chữ ký, mã lỗi gateway mong đợi, retry policy, IP
  allowlist, API truy vấn trạng thái và lệnh hoàn thật của cổng được
  chọn — phải chốt theo tài liệu + sandbox khi OTA-051 có quyết định,
  rồi chạy lại ma trận này trên sandbox trước khi bật thu tiền thật.
- Docker/trình duyệt thật không nằm trong phạm vi lượt QA này.
