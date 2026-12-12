# Quan sát tìm kiếm — OTA-027 (#28)

> Staging dùng cùng `docker-compose.yml` với production demo, chỉ khác biến
> môi trường (xem `docker-compose.override.yml` mẫu bên dưới). Docker không
> chạy được trên VM của Muse nên lần triển khai staging thật đầu tiên vẫn
> phải chạy trên máy có Docker (company server) — xem `docs/demo-script.md`.

## Định vị request chậm bằng traceId

1. Khách (hoặc FE) gửi kèm header `x-trace-id` khi gọi API; nếu không gửi,
   API tự sinh một UUID và trả lại trong header `x-trace-id` của mọi
   response. Mọi error body `{code, message, traceId, action, retryable}`
   mang đúng traceId đó.
2. Tìm traceId trong access log của API (1 dòng JSON/request):
   `grep <traceId> <api-log>`. Dòng log chỉ có các trường:
   `level, msg, traceId, method, route, status, durationMs` — không query,
   không body, không dữ liệu hành khách.
3. Đối chiếu với `GET /api/v1/observability` để xem route đó chậm từ bao
   giờ (p50/p95/p99, số lỗi) và có cảnh báo nào đang bật không.

Ví dụ:

```bash
# Lấy traceId của một lỗi
curl -s -i http://localhost:3001/no-such-path -H 'x-trace-id: support-trace-42'
# -> x-trace-id: support-trace-42
# -> {"code":"NOT_FOUND","message":"...","traceId":"support-trace-42",...}

# Tìm trong log
grep support-trace-42 api.log
# {"level":"info","msg":"request","traceId":"support-trace-42",
#  "method":"GET","route":"GET /no-such-path","status":404,"durationMs":3}
```

## Endpoint quan sát

`GET /api/v1/observability` (không cần session; ở staging/production nên
chỉ mở trong mạng nội bộ):

```json
{
  "uptimeMs": 123456,
  "routes": [
    { "route": "POST /api/v1/flight-searches", "count": 42, "errors": 0,
      "p50Ms": 12, "p95Ms": 48, "p99Ms": 120 }
  ],
  "providerErrors": { "SOLD_OUT": 2, "PRICE_CHANGED": 1 },
  "quota": { "searchesLastMinute": 3, "limit": 120, "remaining": 117 },
  "alerts": []
}
```

- `routes`: thống kê độ trễ theo route (id trong path đã gộp thành `:id`
  để không phình cardinality). `errors` đếm response HTTP ≥ 400.
- `providerErrors`: số lần nguồn (fake/BGT) báo lỗi theo mã —
  `SOLD_OUT`, `PRICE_CHANGED`, `lost-response`… (xem thêm
  `docs/airdata-adapter.md` cho các mã lỗi của Airdata).
- `quota`: số lượt tìm trong 60 giây gần nhất so với giới hạn. **Chỉ quan
  sát, không chặn**: vượt quota chỉ bật cảnh báo. Chặn thật sự là giới
  hạn theo IP của OTA-049 (xem mục dưới).
- `alerts`: `SLOW_P95` (p95 vượt ngưỡng), `HIGH_ERROR_RATE` (tỉ lệ lỗi
  vượt ngưỡng), `SEARCH_QUOTA_EXCEEDED`. Hai cảnh báo đầu chỉ bật khi
  route đã có ≥ 5 mẫu, để không báo nhiễu lúc mới khởi động.

## Cấu hình

| Biến | Mặc định | Ý nghĩa |
| --- | --- | --- |
| `SEARCH_QUOTA_PER_MIN` | `120` | Ngưỡng cảnh báo số lượt tìm/phút |
| `OBSERVABILITY_SLOW_MS` | `1000` | p95 (ms) vượt ngưỡng → cảnh báo `SLOW_P95` |
| `OBSERVABILITY_ERROR_RATE` | `0.05` | Tỉ lệ lỗi vượt ngưỡng → cảnh báo `HIGH_ERROR_RATE` |

Giá trị không hợp lệ (không phải số, ≤ 0, tỉ lệ lỗi ngoài (0, 1]) sẽ
rơi về mặc định. Thống kê giữ trong bộ nhớ của từng tiến trình API
(tối đa 1000 mẫu/route); restart API là reset — đủ cho staging/demo,
chưa phải hệ quan sát tập trung (thuộc S2, OTA-039).

## Giới hạn chống lạm dụng theo IP (OTA-049)

`apps/api/src/rate-limit.ts` — cửa sổ cố định trong bộ nhớ tiến trình
(một instance API; nhiều instance cần kho chung như Redis trước khi
tin vào con số tuyệt đối):

| Endpoint | Mặc định | Vượt giới hạn |
| --- | --- | --- |
| `POST /flight-searches` | 60/phút/IP (`SEARCH_RATE_LIMIT_PER_MIN`) | `429 RATE_LIMITED` + `Retry-After` |
| `POST /order-lookup/challenges` | 30/15 phút/IP (`LOOKUP_MAX_CHALLENGES_PER_IP`) | Vẫn 202 chung, không gửi OTP |
| `POST /order-lookup/verify` | 60/15 phút/IP (`LOOKUP_MAX_VERIFIES_PER_IP`) | Vẫn 401 chung như OTP sai |

Đặt biến = `0` để tắt một giới hạn (chỉ load test nội bộ). IP khách
lấy từ socket, trừ khi `TRUST_PROXY=true` (API chỉ vào được qua
reverse proxy của mình — compose bật sẵn vì nginx web đứng trước và
cổng API là loopback) thì lấy phần tử **cuối** của `X-Forwarded-For`
(phần proxy tự thêm, khách không giả được). API lộ trực tiếp ra ngoài
mà bật `TRUST_PROXY` thì kẻ tấn công giả header để né giới hạn.

## Log che dữ liệu nhạy cảm

Mọi giá trị log qua `redactForLog` đều bị che nếu khóa trùng (không phân
biệt hoa thường): `contact, email, phone, firstName, lastName, name,
dateOfBirth, dob, passengers, passport, idNumber, sessionId, csrfToken,
apiKey, authorization, token, password, secret, otp, pnr, holdCode,
bookingCode, orderCode, card, cardNumber, cvv, payment, billing…`
(thành `[REDACTED]`). Thông báo lỗi hệ thống còn được quét bằng
`redactText` để che email và dãy số dài (≥ 9 chữ số). Quy tắc:
**khi nghi ngờ thì che** — dữ liệu hành khách không bao giờ cần thiết để
định vị một request chậm, vì đã có traceId.

## Staging (compose override mẫu)

```yaml
# docker-compose.override.yml — đặt cạnh docker-compose.yml trên máy staging
services:
  api:
    environment:
      - PROVIDER_MODE=fake
      - SEARCH_QUOTA_PER_MIN=120
      - OBSERVABILITY_SLOW_MS=1000
      - OBSERVABILITY_ERROR_RATE=0.05
```

Chạy `docker compose up --build -d`, kiểm tra `GET /ready` (readiness:
200 khi DB trả lời, 503 khi không; `GET /health` chỉ là liveness) rồi
`GET /api/v1/observability` trước khi mở cho người dùng thử.
