# OTA-044 — Chênh giá trước gửi vs sau giữ (TC-12, TC-24)

Nghiệm thu: **chênh trước gửi yêu cầu xác nhận mới, chênh sau giữ chuyển
nhân viên.** Hai thời điểm chênh giá được xử lý khác nhau, không bao giờ
âm thầm thu theo giá khách chưa đồng ý.

## 1. Chênh trước gửi (quote → order)

Đã có từ trước OTA-044:

- Báo giá lại khi giá đổi trả `PRICE_CHANGED` kèm giá cũ/giá mới
  (dòng giá ×1,08, phí dịch vụ không đổi — `docs/pricing-rules.md`).
- Tạo đơn khi chưa đồng ý giá mới bị chặn; khách phải accept báo giá
  mới, tick đồng ý gắn với phiên bản báo giá (OTA-034).
- Tổng khách rà soát không khớp tổng hệ thống (`TOTAL_MISMATCH`) bị
  từ chối tạo đơn.

## 2. Chênh sau giữ (hold → confirmed total)

Hãng giữ chỗ nhưng tổng xác nhận khác tổng khách đã đồng ý
(`price_delta_vnd <> 0`, cả dương lẫn âm). Worker phát hiện ở cả ba
đường ghi `HELD`:

| Đường | Nguồn chênh |
|---|---|
| Dispatch confirm | `confirmHold` trả `priceDeltaVnd` |
| Reconcile lookup (`UNKNOWN`/stale `DISPATCHING`) | `lookupByReference` trả `priceDeltaVnd` |
| Retrieve apply | `retrieveBooking` trả `priceDeltaVnd`; đồng thời đơn `HELD` cũ đã ghi delta nhưng chưa gắn cờ (giữ trước OTA-044) cũng được gắn cờ khi retrieve, kể cả khi phiên bản đã đồng bộ |

Khi phát hiện, trong cùng transaction (`applyPriceMismatch` trong
`apps/worker/src/hold.ts`):

- `orders.price_mismatch_at` được gắn (cột mới, migration idempotent
  trong `apps/api/src/schema.ts`); điều kiện `price_mismatch_at IS NULL`
  là chốt idempotent — áp lại không nhân đôi event/thông báo.
- `support_escalated_at` được gắn (giữ thời điểm escalate sớm hơn nếu
  đã có), `pay_by` và `payment_lock_expires_at` bị xóa: đơn vẫn `HELD`
  (chỗ đã giữ) nhưng **không thanh toán được ở cả hai mức giá**, và
  không bị quét hết hạn khóa thanh toán.
- Event `PRICE_MISMATCH_AFTER_HOLD` (payload chỉ gồm `commandId`,
  `scenario`, `priceDeltaVnd` — không PNR/PII) và thông báo
  `PRICE_MISMATCH` (mã đơn đã che, thương hiệu/kênh hỗ trợ từ
  `SystemConfig`) được ghi cùng transaction. **Không** gửi
  `ORDER_HELD`/nhắc hết hạn; guard lúc gửi cũng chặn hai loại đó và chỉ
  gửi `PRICE_MISMATCH` khi đơn còn `HELD` + đã gắn cờ.
- Nếu đồng thời đổi giờ bay (OTA-043) và chênh giá: cả hai cờ cùng gắn,
  vẫn không gửi `ORDER_HELD`/nhắc hết hạn.

API expose `priceMismatch: boolean` trong order view, lookup view và
support view (support kèm `priceDeltaVnd`); `paymentBlocked = true`,
`payBy = null`, `nextStep` yêu cầu chưa thanh toán/chưa đặt lại và chờ
hỗ trợ liên hệ. Web ẩn thanh toán theo `paymentBlocked`/`priceMismatch`.

## 3. Quy trình nhân viên

1. Nhận ca qua support console (đơn có `priceMismatch`, đã escalate):
   claim ca, xem `priceDeltaVnd` (dương = hãng xác nhận cao hơn giá đã
   đồng ý; âm = thấp hơn), tổng đã đồng ý và tổng hãng xác nhận.
2. Liên hệ khách trình bày hai mức tổng + chênh lệch theo dòng giá/phí;
   không đọc PNR đầy đủ qua kênh không xác thực.
3. Chỉ tiếp tục khi khách đồng ý rõ ràng mức giá sẽ thu; ghi lại thời
   điểm/nội dung đồng ý vào ghi chú ca. Khách không đồng ý: không thu
   tiền, xử lý hủy/để hết hạn giữ theo quy trình hãng.
4. Chênh âm cũng chuyển nhân viên (không tự thu theo giá thấp hơn) cho
   tới khi PO chốt quy tắc ở OTA-026 (#27).

## 4. Giới hạn hiện tại

- Chưa thanh toán thật/hoàn tiền thật: "dừng thanh toán" hiện là chặn
  ở trạng thái/API/thông báo; chưa có cổng thanh toán, chưa có luồng
  thu bổ sung/hoàn chênh lệch, chưa hủy giữ chỗ phía hãng thật.
- Quy tắc tiền cuối cùng (thu theo giá nào, ai chịu chênh, hoàn phí)
  chờ PO duyệt OTA-026 (#27) và `docs/pricing-rules.md`; tài liệu này
  chỉ chốt hành vi hệ thống: dừng thu + chuyển nhân viên.
- Fake provider chỉ có kịch bản chênh dương (`price-change`, ×1,08);
  chênh âm được khóa bằng unit test ở mức helper/predicate, adapter
  thật (Airdata/BGT) phải trả delta thật qua cùng seam.
- Chưa có nút "đồng ý giá mới sau giữ" cho khách tự xác nhận trên web;
  việc xác nhận đi qua nhân viên như §3.
