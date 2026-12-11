# Báo giá và kiểm tra lại giá (OTA-019)

## Vấn đề

Giá vé có thể đổi giữa lúc khách xem và lúc tạo đơn, và một gói có thể
hết chỗ sau khi đã hiện trong kết quả tìm. Server là nguồn sự thật duy
nhất về giá: FE không tự quyết giá/hạn giữ, chỉ hiển thị lại tổng server
đã báo và gửi lại tổng đó để server đối chiếu.

## Luồng

1. `POST /api/v1/flight-quotes` tạo báo giá (snapshot): offer đã chọn +
   `priceBreakdown` + `serviceFeeVnd` + `totalPriceVnd` + hạn `expiresAt`.
   Bất biến: `totalPriceVnd = sum(priceBreakdown.totalVnd) + serviceFeeVnd`.
2. Đổi giá: báo giá đầu tiên ở scenario `price-change` trả `PRICE_CHANGED`
   kèm `previousTotalPriceVnd`; tạo báo giá lại (re-quote) cho cùng
   search/offer/package sinh **báo giá mới** (`quoteId` khác) ở trạng thái
   `ACTIVE` với giá mới. Đơn chỉ tạo được từ báo giá `ACTIVE` (đã chấp
   thuận giá mới qua `POST /flight-quotes/:quoteId/accept`).
3. Hết chỗ: scenario demo `sold-out` mô phỏng provider báo gói vừa hết
   chỗ — `POST /api/v1/flight-quotes` trả `409 SOLD_OUT`
   (action `CHOOSE_ANOTHER`), không tạo báo giá, luồng dừng; khách chọn
   gói khác hoặc tìm lại. Tương lai provider thật (Airdata) trả lỗi tương
   đương thì map về cùng mã này.
4. Sai tổng bị chặn: `POST /api/v1/orders` nhận thêm
   `expectedTotalPriceVnd` (tùy chọn, FE gửi tổng đang hiển thị ở màn
   checkout). Khác tổng snapshot của báo giá → `422 TOTAL_MISMATCH`
   (action `REQUOTE`), không tạo đơn, không tiêu thụ Idempotency-Key.
   Bỏ trống vẫn tạo đơn như cũ (tương thích client cũ) — nhưng server
   vẫn tự tính lại tổng từ snapshot trước khi tạo đơn (xem dưới).
5. Toàn vẹn snapshot: khi tạo đơn, store tính lại tổng từ
   `selectedPackage.priceBreakdown + serviceFeeVnd` và đối chiếu với
   `totalPriceVnd` đã lưu; lệch → `422 TOTAL_MISMATCH`. Áp dụng cho cả
   `InMemoryStore` và `PgStore` (chung hàm `checkQuoteUsable`).

## Mã lỗi

| Mã | HTTP | Khi nào | Hành động FE |
|---|---|---|---|
| `SOLD_OUT` | 409 | Gói vừa hết chỗ lúc tạo báo giá | `CHOOSE_ANOTHER` — chọn gói khác / tìm lại |
| `TOTAL_MISMATCH` | 422 | Tổng FE gửi khác snapshot, hoặc snapshot lệch | `REQUOTE` — tạo báo giá mới |
| `PRICE_NOT_ACCEPTED` | 422 | Báo giá `PRICE_CHANGED` chưa được chấp thuận | `ACCEPT_PRICE` |
| `QUOTE_EXPIRED` | 410 | Báo giá quá `expiresAt` (15 phút) | `REQUOTE` |

## Kiểm thử (TC-10 / TC-11)

`apps/api/test/app.test.ts` — nhóm `OTA-019 (TC-10/TC-11)`:

- **TC-10a:** order với `expectedTotalPriceVnd` lệch 1.000đ → 422
  `TOTAL_MISMATCH`; order lại đúng tổng → 201 (chứng tỏ lần sai không
  tạo đơn, không kẹt `QUOTE_ALREADY_USED`).
- **TC-10b:** snapshot bị sửa (total lưu lệch 5.000đ so với breakdown) →
  422 `TOTAL_MISMATCH` khi tạo đơn.
- **TC-10c:** đổi giá: re-quote sau `PRICE_CHANGED` → `quoteId` mới,
  `ACTIVE`, đúng giá mới; tạo đơn từ báo giá mới → 201.
- **TC-11:** scenario `sold-out` → quote 409 `SOLD_OUT`; tìm lại
  scenario `success` rồi quote → `ACTIVE` (luồng không kẹt).

## Giới hạn

- `sold-out` là scenario của FakeFlightProvider để demo; provider thật
  cần bảng mã lỗi riêng (xem `docs/airdata-adapter.md` §8) trước khi
  map hết chỗ thật về `SOLD_OUT`.
- `expectedTotalPriceVnd` là kiểm tra phòng vệ ở tầng API; FE vẫn hiển
  thị tổng từ báo giá server trả về, không tự tính.
