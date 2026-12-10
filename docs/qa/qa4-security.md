# qa4 — Checklist & kịch bản test session/bảo mật (demo S0)

Phạm vi: guest session, cách ly dữ liệu theo phiên, idempotency Book, không lộ
secret, dữ liệu giả rõ ràng, validate input, rate/body limit cơ bản.
Đối chiếu hợp đồng kickoff BE OTA-002/003: endpoint `/api/v1/session`,
`/flight-searches`, `/flight-quotes`, `/orders`, `/orders/{id}/book`;
lỗi `{code, message, traceId, action, retryable}`; đối tượng không thuộc
phiên trả **404** (không lộ tồn tại); `Idempotency-Key` bắt buộc cho
`POST /orders` + `/book`; cookie `Secure; HttpOnly; SameSite` + CSRF token
cho request ghi; log che liên hệ/PNR, không log OTP/giấy tờ/thanh toán.

Chạy tự động phần lớn checklist này:

```bash
node scripts/qa4-api-checks.mjs                    # API_BASE mặc định http://localhost:3001
API_BASE=http://localhost:3000 node scripts/qa4-api-checks.mjs   # qua web proxy cùng origin
QA4_STRICT=1 node scripts/qa4-api-checks.mjs       # SKIP tính là FAIL (cổng nghiệm thu)
QA4_RATE=1   node scripts/qa4-api-checks.mjs       # thêm probe rate-limit (burst)
```

Exit code: `0` không FAIL · `1` có FAIL · `2` không kết nối được API
(script in rõ lỗi kết nối). Mục chưa có endpoint (dev chưa merge) báo
`SKIP`, không giả vờ PASS. Script chỉ dùng dữ liệu giả
(`qa4.demo@example.com`, `0900000000`), không in cookie/CSRF ra log.

## 1. Guest session cookie

| # | Kịch bản | Kỳ vọng |
|---|---|---|
| S1 | `GET /api/v1/session` từ trình duyệt mới | 200, `Set-Cookie` phiên có `HttpOnly`, `SameSite=Lax/Strict`, `Path=/`; body có `csrfToken`, `serverTime` |
| S2 | Cùng request qua HTTPS (company server có TLS) | Cookie thêm `Secure`. Thiếu `Secure` trên http localhost chấp nhận được cho demo nội bộ, **không** chấp nhận khi đã có https |
| S3 | Hai trình duyệt/phiên khác nhau gọi `/session` | Cookie khác nhau, không cố định/dùng chung (chống session fixation) |
| S4 | FE đọc `document.cookie` | Không thấy cookie phiên (HttpOnly) — FE không tự lưu session token ở localStorage |
| S5 | `POST` ghi (search/quote/order/book) không kèm `X-CSRF-Token` hoặc token sai/của phiên khác | 401/403, không tạo dữ liệu |
| S6 | Cookie bị sửa 1 ký tự / cookie rác | Coi như phiên mới hoặc 401, không 500, không vào được đơn của phiên gốc |
| S7 | Phiên hết hạn (TTL) rồi `GET /orders/{id}` | 401/404 theo hợp đồng, UI hướng dẫn tạo phiên/tìm lại, không lộ dữ liệu đơn cũ |

Tự động: S1–S3, S5 (script). Thủ công: S4, S6, S7.

## 2. Cách ly theo phiên (đơn / search / quote)

Nguyên tắc: ID ngẫu nhiên **không phải** quyền truy cập; mọi đọc/ghi kiểm
tra sở hữu theo phiên ở BE, sai phiên = 404 giống hệt không tồn tại
(không phân biệt được "có đơn này nhưng của người khác").

| # | Kịch bản | Kỳ vọng |
|---|---|---|
| I1 | Phiên A tạo đơn; phiên B `GET /orders/{id}` | 404, body lỗi chuẩn, không chứa mã đơn/giá/hành khách |
| I2 | Không cookie `GET /orders/{id}` | 401/403/404, không lộ dữ liệu |
| I3 | Phiên A `GET /orders/{uuid-không-tồn-tại}` | 404 cùng dạng với I1 (không oracle phân biệt) |
| I4 | Phiên B `POST /orders` bằng `quoteId` của A | 404 (chấp nhận tạm 403/410/422 nhưng ghi nhận lệch hợp đồng) |
| I5 | Phiên B `GET /flight-searches/{searchId}` của A; dùng `offerId` của A tạo quote | 404 |
| I6 | Phiên B `POST /orders/{id}/book` đơn của A | 404, đơn A không đổi trạng thái, không phát sinh lệnh Book |
| I7 | Quote hết hạn (`expiresAt` qua) rồi tạo đơn — cần TTL ngắn ở môi trường test hoặc sửa đồng hồ/`expiresAt` trong DB test | 410 `QUOTE_EXPIRED` + action `REQUOTE`; không tạo đơn, không tự gia hạn giá cũ |
| I8 | Quote đã tạo 1 đơn, tạo đơn thứ hai cùng quote (cùng phiên) | 409/422, chỉ 1 đơn tồn tại cho quote đó |
| I9 | Tải lại trang / mở lại URL đơn trong cùng phiên | Đọc đúng đơn đã lưu, số lần gửi Book không tăng |

Tự động: I1–I6, một phần I9 (GET lặp). Thủ công/DB: I7, I8, I9 trên UI.

## 3. Idempotency Book (chống trùng lệnh giữ chỗ)

| # | Kịch bản | Kỳ vọng |
|---|---|---|
| B1 | `POST /book` cùng `Idempotency-Key` + cùng payload 2 lần (kể cả double-click/retry mạng) | Lần 2 trả kết quả đã chấp nhận (200/202) hoặc 409 có kiểm soát; **một** lệnh Book duy nhất, `bookingStatus` + `holdCodes` không đổi |
| B2 | Cùng key, payload khác | 409 `IDEMPOTENCY_CONFLICT` |
| B3 | Đơn đã `HELD`, book lại bằng key **mới** | Không tạo hold thứ hai; `holdCodes` không đổi (409/422 hoặc trả trạng thái hiện tại) |
| B4 | Hai key khác nhau gửi đồng thời cho cùng ý định đặt | Chỉ 1 lệnh Book thắng (ràng buộc DB), lệnh còn lại 409/trả trạng thái hiện tại |
| B5 | `POST /orders` trùng key + cùng payload | Trả lại đơn đã tạo, không nhân đôi đơn nháp |
| B6 | Worker mất phản hồi sau khi gửi Book | Đơn `UNKNOWN`, khóa book lại + thanh toán, UI hiện "đang xác minh"; không đoán PNR, không tự gửi lại khi chưa có bằng chứng đối chiếu `clientRef` |
| B7 | Thiếu `Idempotency-Key` ở `POST /orders`/`/book` | 400, không tạo đơn/lệnh |

Tự động: B1, B3. Thủ công/test worker: B2, B4–B7 (cần đếm lệnh Book thực
tế ở worker/DB, script API chỉ chứng minh được qua status/hold_code).

## 4. Không lộ secret (response / config / log)

| # | Kịch bản | Kỳ vọng |
|---|---|---|
| K1 | `GET /api/v1/system-config` | Chỉ cấu hình thương hiệu/vận hành công khai; **không** có khóa dạng `*secret*`, `*password*`, `apiKey`, `databaseUrl`, `redisUrl`, `mongoUrl`, `jwt*`, token; không chuỗi kết nối `postgres://`/`redis://`/`mongodb://` |
| K2 | `GET /health` | Chỉ trạng thái + `providerMode`; không version nội bộ nhạy cảm, không env, không stack |
| K3 | Mọi response search/quote/order + body lỗi | Không secret như K1, không stack trace/đường dẫn `node_modules`, lỗi đúng dạng `{code,message,traceId,action,retryable}` |
| K4 | `docker compose logs api worker` sau 1 flow đầy đủ | Không in nguyên văn email/SĐT/PNR đầy đủ, không OTP, giấy tờ, dữ liệu thanh toán, không cookie/CSRF/`SESSION_SECRET`; liên hệ/PNR đã che |
| K5 | Repo + image demo | `.env` không vào git; `.env.example`/compose chỉ giá trị giả demo; không credential BGT thật; `PROVIDER_MODE=fake` |
| K6 | Bundle web (`apps/web/dist`) | Không chứa secret/API key (mọi khóa trong bundle coi như công khai) |

Tự động: K1–K3 (quét khóa + mẫu giá trị). Thủ công: K4–K6
(`grep -riE 'secret|password|api[_-]?key' apps/web/dist` phải sạch trừ
chuỗi hiển thị vô hại).

## 5. Dữ liệu giả rõ ràng (không gây hiểu nhầm đặt vé thật)

| # | Kịch bản | Kỳ vọng |
|---|---|---|
| F1 | `GET /health` | `providerMode=fake` |
| F2 | `system-config.featureFlags` | `payment=false`, `ticketing=false` (hold có thể bật cho demo) |
| F3 | UI mọi màn hình chính + màn đơn | Ghi rõ "dữ liệu giả / demo — chưa đặt vé thật, chưa thu tiền"; mã giữ chỗ ghi là mã giả |
| F4 | Response đơn | Có dấu hiệu fake/demo (trường/cờ/mã giữ tiền tố giả) để FE hiển thị đúng; thiếu thì FE vẫn phải tự ghi nhãn demo |
| F5 | Seed/test data | Hành khách/liên hệ giả (`example.com`, số 0900000000…), không dữ liệu khách thật, không PNR/OTP thật |

Tự động: F1, F2, F4 (WARN nếu thiếu dấu hiệu). Thủ công: F3, F5.

## 6. Validate input

| # | Kịch bản | Kỳ vọng |
|---|---|---|
| V1 | Ngày đi quá khứ / sai định dạng / khứ hồi thiếu `returnDate` / `returnDate < departDate` | 400/422, message tiếng Việt hiển thị được |
| V2 | `inf > adt`; `adt=0`; tổng khách > 9; số âm/thập phân | 400/422 (INF ngồi cùng ADT nên không vượt ADT) |
| V3 | `origin = destination`; mã sân bay không phải 3 chữ hoa; sân bay không tồn tại | 400/422 |
| V4 | Email sai định dạng; SĐT sai (chữ, quá ngắn/dài); thiếu liên hệ | 400/422, **không** tạo đơn, quote không bị tiêu thụ bởi attempt lỗi |
| V5 | `acceptedTotal` bị sửa nhỏ hơn tổng quote (vd 1 VND); `termsVersion` cũ | 409/422 `PRICE_CHANGED`/tương đương; BE không tin giá FE gửi, tổng do BE tính (VND nguyên) |
| V6 | Hành khách thiếu họ tên/ngày sinh; ngày sinh tương lai; loại khách không khớp số lượng đã tìm | 400/422 |
| V7 | Trường lạ/thừa trong body, kiểu sai (string thay số) | 400 hoặc bỏ qua an toàn; không 500, không ghi dữ liệu rác |
| V8 | Giá/tổng trong response | Số nguyên VND, không thập phân, không âm; thành phần giá cộng khớp tổng |

Tự động: V1 (quá khứ), V2 (INF>ADT, ADT=0), V3, V4, V5, V8 một phần.
Thủ công: còn lại.

## 7. Rate / body limit & độ bền cơ bản

| # | Kịch bản | Kỳ vọng |
|---|---|---|
| R1 | Body JSON > giới hạn (scaffold 100kb) | 413, không 500 |
| R2 | JSON hỏng | 400 sạch, không stack |
| R3 | Route không tồn tại | 404 sạch |
| R4 | Burst `POST /flight-searches` (QA4_RATE=1, 60 request) | Có 429 khi vượt ngưỡng cấu hình; demo nội bộ ngưỡng phải đủ rộng để không chặn người xem demo |
| R5 | Burst `GET /system-config`/`/health` | Không sập API; có cache header hợp lý cho system-config |
| R6 | Header bảo mật cơ bản trên web/API (nếu qua nginx) | Kiểm tra tay: `X-Content-Type-Options: nosniff`; cân nhắc `Referrer-Policy`; CSP để sau demo nếu chưa có |

Tự động: R1–R4. Thủ công: R5–R6.

## 8. Rủi ro còn lại cho demo 9h (ghi nhận, không chặn nếu đúng phạm vi)

- **Mật khẩu/secret demo trong compose** (`POSTGRES_PASSWORD`,
  `SESSION_SECRET` mặc định): chỉ an toàn khi server nội bộ, DB/Redis/Mongo
  bind `127.0.0.1`, API bind localhost sau web proxy. Nếu mở cổng ra
  internet/LAN rộng phải đổi qua `.env` trước. Kiểm tra `docker compose ps`
  không expose 5432/6379/27017/3001 ra ngoài.
- **Chưa có tài khoản/OTP**: quyền xem đơn dựa hoàn toàn vào cookie phiên;
  ai có cookie là xem được đơn — đúng thiết kế guest demo, nhưng không
  chia sẻ link/cookie, và tra cứu ngoài phiên (OTP) để sau S0.
- **Rate limit/CSP/WAF** ở mức cơ bản: đủ cho demo nội bộ, chưa đủ mở
  public.
- **Quote hết hạn (I7) và đếm lệnh Book thật (B4/B6)** cần test DB/worker
  hoặc TTL ngắn để chứng minh; script API một mình chưa chứng minh được.
- Nếu `Secure` cookie bật trong khi demo chạy http thuần, trình duyệt sẽ
  không gửi cookie → mất phiên; cấu hình theo scheme thực tế của server.
