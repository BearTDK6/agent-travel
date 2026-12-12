# OTA-070 — Analytics ẩn danh + SEO/cache (#71)

Ghi sự kiện hành trình (funnel) ẩn danh first-party, tách tìm → chọn →
báo giá → giữ chỗ → thanh toán → đủ vé mà không có PII; đồng thời loại
trang riêng tư khỏi chỉ mục và cache. Không có vendor bên thứ ba.

## Sự kiện và chiều dữ liệu

Chỉ 6 sự kiện, mỗi sự kiện một `outcome` trong allowlist, kèm tối đa 3
chiều thô. Ngoài các trường này **không có gì khác được gửi**: không
order/search/session/offer/package/quote id, không tên/email/SĐT/PNR,
không số tiền chính xác, không URL/hash/query/referrer, không
user-agent thô, không tuyến bay hay ngày bay chính xác.

| Sự kiện | Khi nào phát | Outcome | Chiều kèm theo |
| --- | --- | --- | --- |
| `search_completed` | Tìm chuyến thành công | `results` / `no_results` | cabin, dải số khách, dải lead-days |
| `offer_selected` | Khách bấm chọn gói (kể cả khi báo giá sau đó lỗi/hết chỗ) | `selected` | cabin, dải số khách, dải lead-days |
| `quote_created` | Tạo báo giá thành công | `active` / `price_changed` | cabin, dải số khách, dải lead-days |
| `hold_created` | Quan sát đơn chuyển sang `HELD` trong phiên trang | `held` | cabin, dải số khách |
| `payment_completed` | Quan sát thanh toán chuyển sang `PAID` trong phiên trang | `paid` | cabin, dải số khách |
| `ticket_issued` | Quan sát đơn chuyển sang `TICKETED` trong phiên trang | `ticketed` | cabin, dải số khách |

- `cabin`: `ECONOMY` / `PREMIUM_ECONOMY` / `BUSINESS` / `FIRST`.
- `passengerBand`: `1` / `2` / `3-4` / `5+` (không gửi số khách chính xác).
- `leadDaysBand`: `0-1` / `2-7` / `8-30` / `31+` ngày tới ngày bay
  (không gửi ngày bay).
- Báo giá đổi giá vẫn là một `quote_created` với outcome
  `price_changed`; khách đồng ý giá mới **không** phát thêm sự kiện
  (tránh phình giai đoạn báo giá).
- Màn hình hỗ trợ nội bộ và tra cứu đơn **không** phát sự kiện nào.

Mã nguồn: `apps/web/src/analytics.ts` (allowlist phía client, loại bỏ
mọi trường lạ trước khi gửi) và `apps/api/src/analytics.ts` (validator
phía server — hàng rào chống PII thật sự).

## Gửi và chống đếm trùng

- `POST /api/v1/analytics/events`, first-party cùng origin,
  `credentials: "omit"` (cookie phiên khách không đi kèm), không
  cookie/localStorage/định danh nào được tạo. Fire-and-forget: lỗi gửi
  bị nuốt, không chặn luồng đặt vé, không retry (retry có thể đếm trùng
  — analytics chấp nhận mất mát).
- Ba mốc cuối (`hold_created`, `payment_completed`, `ticket_issued`)
  dedupe **một lần mỗi lần tải trang**, và thanh toán/vé chỉ phát khi
  **quan sát được chuyển trạng thái trong phiên trang** (ví dụ
  `OPEN → PAID`, `HELD → TICKETED`). Giữ chỗ phát khi quan sát chuyển
  sang `HELD`, hoặc lần đầu thấy `HELD` ngay sau khi chính trang này
  gửi giữ chỗ. Hệ quả có chủ đích:
  - Tải lại trang đơn đã `HELD`/`PAID`/`TICKETED` **không đếm lại**.
    Đổi hash sang đơn khác trong cùng lần tải trang cũng không đếm:
    `OrderScreen` remount theo `key={orderId}` nên trạng thái quan sát
    của đơn trước không ghép với mốc của đơn sau (QA #131).
  - Thanh toán/xuất vé hoàn tất khi không có tab nào đang theo dõi
    (đóng tab, quay lại ở tab mới đã thấy `PAID`) **không được đếm** —
    số liệu mốc cuối là cận dưới, không phải sổ cái.
  - Đặt chuyến thứ hai trong cùng một lần tải trang không đếm lại mốc
    cuối (dedupe theo tên sự kiện, vì không được lưu id để phân biệt).

## API và dashboard

- `POST /api/v1/analytics/events` — ẩn danh, miễn CSRF (không cookie,
  không tác động phiên/đơn; chỉ tăng bộ đếm tổng hợp). Ba lớp rào:
  rate-limit theo IP (`ANALYTICS_RATE_LIMIT_PER_MIN`, mặc định
  60/phút/IP, mẫu OTA-049; `0` = tắt cho load-test local), giới hạn
  body 2 KB đo trên body thật đã parse (sau giải nén — body chunked
  không có `Content-Length` và body gzip khai độ dài đã nén đều không
  lách được, QA #131), validator allowlist chặt — **bất kỳ trường lạ nào cũng bị
  từ chối 400** với thông điệp chung, không echo nội dung. Body sự kiện
  không bao giờ được log (access log OTA-027 chỉ có route/status).
  Thành công: `202 {accepted: true}`, kèm `Cache-Control: no-store` và
  `X-Robots-Tag: noindex, nofollow, noarchive`.
- `GET /api/v1/analytics/funnel` — **chỉ nhân viên** (bearer token
  `SUPPORT_STAFF` như màn hỗ trợ; thiếu/sai token → 401, chưa cấu hình
  → 503). Số đếm tổng hợp không công khai, khác snapshot observability
  OTA-027. Trả JSON: `countingSince`, `totalEvents`, `stages[]` theo
  thứ tự funnel (`event`, `count`, `byOutcome`,
  `conversionFromPrevious`, `conversionFromSearch`) và `dimensions`
  (đếm theo cabin/dải khách/dải lead-days trên mọi sự kiện).
  Tỉ lệ chuyển đổi là số thô, **không kẹp**: có thể > 1 (ví dụ mốc cuối
  quan sát sau khi API restart làm reset các giai đoạn trước, hoặc
  dedupe/giới hạn quan sát ở trên) và `null` khi mẫu số bằng 0.
- Lưu trữ: **bộ đếm tổng hợp trong bộ nhớ** theo tiền lệ observability
  OTA-027 — không có dòng sự kiện thô để rò rỉ, join hay lưu giữ.
  Giới hạn rõ ràng: **restart API là reset số đếm**, nhiều instance thì
  mỗi instance đếm riêng. Muốn lịch sử bền vững phải làm tiếp một bảng
  tổng hợp (không lưu sự kiện thô) trước khi coi số liệu là sổ sách.

## Riêng tư

- Không định danh, không cookie, không fingerprint: không thể nối một
  sự kiện với một khách/đơn/phiên từ dữ liệu analytics. IP chỉ dùng
  thoáng qua làm khóa rate-limit trong bộ nhớ (như OTA-049), không lưu
  cùng sự kiện, không log cùng body.
- Không gửi dữ liệu cho bên thứ ba; chưa có vendor/consent banner vì
  dữ liệu là đếm tổng hợp ẩn danh first-party. Nếu sau này thêm vendor
  hoặc định danh, phải có quyết định PO + consent trước.
- Validator phía server là hàng rào chính: client lỗi hay cố tình gửi
  PII đều bị 400 và không được đếm.

## SEO và cache

- `index.html`: meta description tiếng Việt mô tả dịch vụ chung (không
  khẳng định thương hiệu cứng — thương hiệu lấy từ `SystemConfig` lúc
  chạy), meta robots mặc định `index, follow` cho trang công khai.
- Robots động theo hash (`applyRobotsMeta` trong `analytics.ts`, gọi
  khi tải trang, khi hash đổi và khi đổi màn hình): `#/don-hang/...`,
  `#/tra-cuu`, `#/ho-tro` → `noindex, nofollow, noarchive`; còn lại
  `index, follow`. Hash không bao giờ tới server/crawler nên đây là
  tín hiệu best-effort cho renderer chạy JS, xếp lớp cùng các rào dưới.
- `apps/web/public/robots.txt`: chặn `/api/` và `/health`, trang công
  khai vẫn index được. **Không** khai sitemap/canonical vì chưa có
  domain production thật — bịa domain còn tệ hơn bỏ trống; bổ sung khi
  có domain.
- `apps/web/nginx.conf`:
  - `/api/` và `/health`: `Cache-Control: no-store` (gỡ header cache
    upstream để không trùng), `X-Robots-Tag: noindex, nofollow,
    noarchive`.
  - `/assets/` (file băm của Vite): `public, max-age=31536000,
    immutable`.
  - `/index.html`: `no-store` để shell + meta robots không bao giờ cũ.
  - `/robots.txt`: `public, max-age=3600`.
  - Lưu ý: `no-store` trên `/api/` ghi đè cache ngắn hạn mà API tự đặt
    cho vài endpoint công khai (system-config/airports) khi đi qua
    nginx — đúng yêu cầu OTA-070 (API riêng tư không cache); muốn tối
    ưu lại phải tách location riêng có chủ đích.

## Kiểm thử

- Web (`apps/web/test/analytics.test.ts`): allowlist loại id/PII/tiền/
  URL, outcome sai bị bỏ, dải khách/lead-days, dedupe mốc cuối, lỗi gửi
  không ném, reload không đếm lại, chuyển trạng thái mới đếm, robots
  theo hash, guard tĩnh index/robots.txt/nginx, màn hỗ trợ không phát
  sự kiện, sender first-party không credential/vendor.
- API (`apps/api/test/analytics.test.ts`): validator từ chối trường
  lạ/PII và enum sai, tổng hợp + tỉ lệ chuyển đổi đúng, POST ẩn danh
  không cookie/CSRF, dashboard staff-only 401, rate-limit 429.
- Docker/compose không chạy được trên VM của Muse: nginx chỉ được kiểm
  tra tĩnh (test guard + đọc cấu hình), chưa chạy `nginx -t` trong
  container thật — QA/pilot kiểm chứng khi dựng stack.
