# OTA-028 — Tạo đơn và lưu ảnh chụp giá (TC-15)

## Vấn đề

Trước OTA-028, đơn hàng lưu tổng tiền + offer snapshot nhưng:

1. **PII lưu plaintext** trong Postgres (`order_passengers` + `orders.contact`).
2. **Không lưu "phiên bản đã chấp nhận"**: không có bằng chứng khách đã
   chấp thuận giá/điều khoản nào (phiên bản biểu phí, phiên bản điều khoản,
   thời điểm chấp thuận).
3. **Giá client gửi** không được dùng (đã đúng từ OTA-019), nhưng chưa có
   test khóa hành vi này ở tầng đơn hàng.

## Thiết kế

### 1. Ảnh chụp giá — `OrderPriceSnapshot`

Tại `POST /api/v1/orders`, API build snapshot **chỉ từ dữ liệu phía
server** (quote snapshot + search + SystemConfig) và lưu vào cột mới
`orders.price_snapshot JSONB` (migration idempotent trong `schema.ts`):

| Trường | Nguồn |
| --- | --- |
| quoteId / offerId / packageId / fareGroup / bookingClass | quote |
| priceBreakdown / serviceFeeVnd / totalPriceVnd | quote (đơn giá từng loại khách + phí) |
| conditions (refundable / changeable / description) + baggageKg / cabinBaggageKg | gói đã chọn trong quote |
| feeVersion | `feeVersion` của search (SystemConfig.version lúc tìm, OTA-018) |
| termsVersion | SystemConfig.termsVersion lúc tạo đơn |
| acceptedAt | thời điểm tạo đơn |

Snapshot là **bất biến**: store lưu deep copy; thay đổi quote sau đó
không viết lại đơn. Đơn hàng công khai (`GET /api/v1/orders/:id`) không
trả snapshot — đây là bằng chứng nội bộ, QA/đối soát đọc trực tiếp từ
store/DB. Hàng tạo trước OTA-028 có `price_snapshot = NULL`; khi đọc,
store tái tạo từ offer đã lưu và đánh dấu `feeVersion: 0`,
`termsVersion: "unknown"` để không ai nhầm đó là chấp thuận đã ghi.

Một đơn mỗi quote đã có từ trước (cột `orders.quote_id UNIQUE` +
409 `QUOTE_ALREADY_USED` ở cả hai store) và được khóa bằng test TC-15.

### 2. Mã hóa PII lưu trữ — `apps/api/src/pii.ts`

- AES-256-GCM, IV ngẫu nhiên 12 byte mỗi giá trị; dạng lưu
  `enc:v1:<base64(iv || tag || ciphertext)>`.
- Khóa từ env `PII_ENCRYPTION_KEY` (base64 của 32 byte). Chưa đặt →
  khóa fallback chỉ-dùng-cho-demo + cảnh báo log (cùng mẫu với
  `SESSION_SECRET`); khóa sai độ dài → lỗi khởi động đường mã hóa.
- Mã hóa: tên + ngày sinh hành khách, tên + email + SĐT liên hệ — chỉ ở
  **PgStore** (tầng persistence). InMemoryStore là bộ nhớ tạm của
  tiến trình, không có "at rest", nên giữ plaintext và ghi rõ trong
  `store.ts`; không dùng InMemoryStore cho traffic thật.
- Sai khóa / sửa ciphertext → giải mã throw (fail closed), đơn không
  đọc được thay vì trả dữ liệu rác. Log không bao giờ chứa PII đã giải
  mã (xem `observability.redactText`).

Tạo khóa: `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`

### 3. Sửa giá trên trình duyệt vô hiệu

`POST /api/v1/orders` không đọc `totalPriceVnd` / `priceSnapshot` từ
body — tổng tiền luôn lấy từ quote snapshot và kiểm tra lại bằng
`checkQuoteUsable` (tính lại từ priceBreakdown + phí). Nếu client gửi
`expectedTotalPriceVnd` khác quote → 422 `TOTAL_MISMATCH`.

## Ca kiểm thử TC-15

`apps/api/test/order-snapshot.test.ts` (chạy trên InMemoryStore):

- **TC-15a** pii: round-trip 4 loại trường, ciphertext không chứa
  plaintext, cùng plaintext mã hóa khác nhau mỗi lần, sửa ciphertext /
  sai khóa → throw, plaintext không đúng format → throw, khóa sai độ
  dài → throw, chuỗi rỗng đi qua.
- **TC-15b** snapshot: đơn 201 lưu đủ trường (quote/offer/package,
  breakdown, conditions, baggage, feeVersion=1, termsVersion
  `2026-12-10`, acceptedAt), tổng tiền đơn = tổng tiền quote.
- **TC-15c** bất biến: sửa quote sau khi tạo đơn không đổi snapshot.
- **TC-15d** chống sửa giá: body gửi `totalPriceVnd: 1` vẫn tạo đơn
  đúng giá quote; `expectedTotalPriceVnd` sai → 422 TOTAL_MISMATCH.
- **TC-15e** một đơn/quote: đơn thứ 2 cùng quote (key khác) → 409
  QUOTE_ALREADY_USED; replay cùng key + cùng body → 201 cùng orderId;
  cùng key + body khác → 409 IDEMPOTENCY_CONFLICT.
- **TC-15f** đổi giá: quote PRICE_CHANGED sau accept → snapshot giữ
  tổng tiền mới, lớn hơn tổng tiền cũ.

**Probe Postgres thật (QA độc lập làm):** chạy API với `DATABASE_URL`,
tạo đơn, đọc thẳng bảng `orders`/`order_passengers` bằng SQL — các cột
PII phải toàn `enc:v1:…`, không xuất hiện tên/email/SĐT/ngày sinh thật;
`price_snapshot` phải là JSON đúng các trường trên. Probe dùng dữ liệu
giả, dọn DB sau khi chạy.

## Giới hạn đã biết

- Chưa có xoay khóa (key rotation): đổi `PII_ENCRYPTION_KEY` làm đơn cũ
  không giải mã được (fail closed). Xoay khóa là việc riêng khi có yêu
  cầu vận hành — cần job re-encrypt với cả khóa cũ + mới.
- Snapshot không xuất hiện trong response công khai của đơn; tra cứu
  đối soát đọc trực tiếp DB/store.
- Mã hóa áp dụng cho đơn tạo mới qua PgStore; hàng cũ (plaintext) vẫn
  đọc được (giải mã throw nếu cột chứa plaintext — xem `decryptPiiField`:
  giá trị không có prefix `enc:v1:` sẽ throw; hàng plaintext cũ cần
  migrate/re-encrypt trước khi bật đọc bắt buộc — xem ghi chú dưới).

> **Lưu ý migrate dữ liệu cũ:** demo hiện tại chưa có đơn thật nào có
> PII nhạy cảm (toàn dữ liệu giả), nên không cần job backfill. Nếu triển
> khai nơi đã có đơn plaintext, phải chạy job mã hóa lại toàn bộ
> `order_passengers` + `orders.contact` TRƯỚC khi deploy bản này, nếu
> không `GET /orders` của đơn cũ sẽ lỗi 500 (fail closed).
