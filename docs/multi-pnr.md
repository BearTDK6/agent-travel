# Multi-PNR, partial và đổi lịch bay (OTA-043, #44)

Trạng thái: fake/mock only. Khứ hồi phía sản phẩm đã mở trên fake
(OTA-RT-01 #160, xem `docs/round-trip.md`); chưa bán khứ hồi thật
(UAT Retrieve thật còn mở ở #98), chưa nối adapter hãng thật
(OTA-002/#3). Tài liệu này mô
tả mô hình dữ liệu + quy tắc dừng thanh toán để khi nối thật chỉ thay
seam của provider (`confirmHold` / `retrieveBooking` /
`lookupByReference` trong `apps/worker/src/hold.ts`).

## Mô hình

Một đơn có thể gồm nhiều **leg** (chiều bay), mỗi leg một bản ghi của
hãng: khứ hồi thường là 2 PNR riêng (đi/về), một chiều là 1 leg
`outbound`. Bảng `order_pnrs` (PK `order_id + direction`):

| Cột | Ý nghĩa |
| --- | --- |
| `direction` | `outbound` \| `return` |
| `status` | `PENDING` \| `HELD` \| `REJECTED` \| `UNKNOWN` |
| `pnr` | Mã đặt chỗ của leg đó (null khi chưa giữ được) |
| `passenger_count` | Số khách trên leg |
| `departure_at` | Giờ khởi hành **hiện tại** của leg |
| `previous_departure_at` | Giờ khởi hành đã đặt, khi hãng đổi lịch |
| `schedule_changed` | Hãng đã đổi giờ của leg này |
| `reason` | Lý do máy đọc được khi leg bị từ chối (vd `RETURN_SOLD_OUT`) |
| `hold_code` | Mã giữ chỗ riêng của leg (OTA-RT-01; null nếu chưa HELD) |
| `total_price_vnd` | Tiền vé thuần của chiều, chưa phí dịch vụ (OTA-RT-01) |
| `hold_until` / `pay_by` | Hạn giữ / hạn thanh toán của leg (OTA-RT-01; PARTIAL: leg HELD giữ `hold_until`, `pay_by` null) |

Đơn tạo trước OTA-043 không có dòng `order_pnrs`: API tự tổng hợp leg
`outbound` từ trạng thái/PNR/số khách/giờ bay của đơn khi đọc
(`PgStore.fetchOrder`), nên mọi reader thấy cùng một shape
(`Order.legs` trong contracts). Support console thấy leg với PNR đã
che; tra cứu bằng OTP thấy leg **không kèm PNR**.

## Trạng thái tổng hợp (`apps/worker/src/legs.ts`)

`aggregateLegStatus(legs)`:

- Có leg `HELD` **và** leg `REJECTED` hoặc `UNKNOWN` → đơn
  `PARTIAL` (OTA-RT-01; một leg `UNKNOWN` đơn lẻ vẫn là `UNKNOWN`).
- Tất cả `HELD` → `HELD`; tất cả `REJECTED` → `REJECTED`.
- Còn leg `UNKNOWN` → `UNKNOWN` (không đoán leg còn thiếu).
- Còn lại → `PENDING`.

## PARTIAL: dừng thanh toán

Một chiều giữ được, chiều kia bị từ chối là chuyến đi **nửa vời** —
khách không được trả tiền cho nó. Khi worker ghi kết quả partial
(dispatch, đối soát theo reference, hoặc retrieve):

- `orders.status = 'PARTIAL'`, PNR chiều đi vẫn lưu trên đơn + từng leg.
- `pay_by = NULL`, `payment_lock_expires_at = NULL` (API trả
  `paymentBlocked: true`, `payBy: null` — không fallback về
  `holdUntil`), `support_escalated_at = now()`: bộ phận hỗ trợ sở hữu
  đơn (đặt lại chiều thiếu / hoàn / hủy leg đã giữ).
- Event `BOOK_PARTIAL`, reconciliation outcome `PARTIAL` (chỉ lưu hash
  của PNR như các outcome khác), thông báo `ORDER_PARTIAL`.
- **Không** gửi `ORDER_HELD` / nhắc hết hạn giữ chỗ.
- Không có tổng tiền xác nhận (`booked_total_price_vnd` giữ null):
  giá của nửa chuyến đi không phải giá khách được trả.
- Đơn đã `HELD` không bao giờ bị hạ xuống `PARTIAL` bởi kết quả đến
  muộn (guard `status <> 'HELD'`).

## Đổi lịch bay (schedule change)

Hãng đổi giờ khởi hành: leg ghi `departure_at` mới,
`previous_departure_at` = giờ đã đặt, `schedule_changed = true`; đơn
ghi `schedule_changed_at`, `pay_by` + khóa thanh toán bị xóa —
`paymentBlocked: true` dù đơn vẫn `HELD`. Event `SCHEDULE_CHANGED`,
thông báo `SCHEDULE_CHANGED` (thay cho `ORDER_HELD`/nhắc hết hạn;
reminder sweep và send-time guard cũng bỏ qua đơn đã đổi lịch). Khách
chỉ thanh toán sau khi hỗ trợ xác nhận giờ mới với khách — luồng chấp
nhận/từ chối giờ mới chưa làm ở OTA-043.

## Kịch bản fake

Hai scenario mới (chọn khi tìm chuyến, như các scenario demo khác):

- `partial-return-failed`: chiều đi `HELD` với PNR riêng
  (`pnrFor(clientRef + ":outbound")`), chiều về `REJECTED`
  (`RETURN_SOLD_OUT`) → đơn `PARTIAL`.
- `partial-return-unknown` (OTA-RT-01): chiều đi `HELD`, chiều về
  `UNKNOWN` (`RETURN_UNKNOWN`) → đơn `PARTIAL`, khóa thanh toán.
- `schedule-changed`: giữ chỗ thành công nhưng giờ bay dời **+90 phút**
  → đơn `HELD` + `scheduleChanged`, thanh toán bị chặn.

Cả hai đi qua đủ ba seam: book (`confirmHold`), đối soát
(`lookupByReference` → outcome `partial`), đọc lại
(`retrieveBooking` → status `PARTIAL`). Mọi outcome của worker đều
upsert `order_pnrs` trong cùng transaction với thay đổi trạng thái
đơn, kèm event + reconciliation + thông báo như trước.

## Giới hạn hiện tại

- Chưa bán khứ hồi thật (#98): leg `return` chỉ xuất hiện trong
  scenario fake; offer/quote vẫn một chiều.
- Chưa có adapter hãng thật (OTA-002): PNR/giờ đổi lịch là dữ liệu
  fake xác định theo `client_ref`, không đặt vé thật.
- Chưa có luồng khách chấp nhận giờ bay mới / hỗ trợ đặt lại chiều
  thiếu — OTA-043 chỉ dừng thanh toán và chuyển hỗ trợ.
- Thông báo dùng template che dữ liệu như OTA-041 (không PNR/mã giữ
  chỗ trong email), gửi qua fake sender.
