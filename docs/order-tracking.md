# OTA-035 — Theo dõi giữ chỗ và tải lại (FE)

Màn đơn (`#/don-hang/<orderId>`) phân biệt sáu nhóm trạng thái qua hàm
thuần `orderTrackingView(order)` trong `apps/web/src/logic.ts`:

| Nhóm | Điều kiện | Banner | Thanh toán | Tự tải lại (GET) |
|---|---|---|---|---|
| Đang xử lý | `PENDING` | Đang xử lý giữ chỗ, không đặt lại | Ẩn | Có, backoff 1,5s → tối đa 15s, tối đa 5 phút |
| Chưa gửi | `DRAFT` | Đơn chưa gửi yêu cầu giữ chỗ | Ẩn | Không |
| Đã giữ đủ | `HELD` + mã giữ + PNR + tổng hãng xác nhận | Đã giữ chỗ thành công | **Hiện** (demo: nút vô hiệu, chưa thu tiền thật) | Không |
| Một phần | `HELD` nhưng thiếu mã giữ / PNR / tổng xác nhận | Đã giữ một phần, liệt kê phần còn thiếu, chưa thanh toán | **Ẩn** | Có |
| Chưa rõ | `UNKNOWN`, `SUPPORT_REVIEW`, hoặc trạng thái không nhận diện | Đang kiểm tra / chuyển hỗ trợ, không đặt lại | **Ẩn** | `UNKNOWN`/lạ: có; `SUPPORT_REVIEW`: chỉ tải tay |
| Hết hạn | `EXPIRED` | Hạn giữ đã hết | Ẩn | Không |
| Lỗi chắc chắn | `REJECTED` | Giữ chỗ không thành công, chưa phát sinh thanh toán | Ẩn | Không |

## Quy tắc nghiệm thu

- **Refresh không gửi lại Book:** màn đơn chỉ gọi `GET /api/v1/orders/:id`
  (poll tự động và nút "Tải lại trạng thái"); không có đường nào từ màn
  đơn gọi `POST .../book`. Tải lại trang khôi phục đúng đơn từ mã trên
  đường dẫn. Chống trùng phía BE vẫn là Idempotency-Key + ràng buộc DB
  (OTA-029) nếu khách bấm giữ chỗ hai lần ở màn rà soát.
- **Ẩn thanh toán khi một phần hoặc chưa rõ:** khối thanh toán chỉ render
  khi `showPayment` (đã giữ đủ). Mọi nhóm còn lại không có khối/nút thanh
  toán nào trên màn hình.
- Trạng thái lạ từ API được coi là "chưa rõ" — không bao giờ suy ra được
  thanh toán từ một trạng thái chưa biết.
- Kênh hỗ trợ hiển thị từ `SystemConfig`, không hard-code.

## Chưa kiểm chứng / ngoài phạm vi

- Thanh toán thật thuộc sprint sau (cổng thanh toán chưa chốt); nút thanh
  toán hiện vô hiệu và ghi rõ bản demo chưa thu tiền thật.
- "Một phần" hiện định nghĩa theo xác nhận của hãng cho đơn một chiều;
  đơn khứ hồi nhiều chặng (một chặng giữ được, một chặng không) chưa bán
  nên chưa có trạng thái riêng phía BE.
