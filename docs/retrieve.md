# Tích hợp Retrieve và đọc lại đơn — OTA-031 (#32)

> Đọc PNR theo khóa hợp lệ, kiểm tra chủ sở hữu, lưu trạng thái theo phiên bản.
> Phụ thuộc: OTA-002 (#3, Airdata adapter — vẫn mở, chưa có sandbox/quyền
> retrieve thật), OTA-028 (#29, đã đóng: đơn + ảnh chụp giá + mã hóa PII).

## 1. Luồng "đọc lại đơn"

Khách (hoặc hỗ trợ) muốn biết trạng thái mới nhất của đơn từ hãng — ví dụ
đơn đang `UNKNOWN` sau khi mất phản hồi, hoặc đơn đã `HELD` từ lâu và cần
xác nhận lại trước khi thanh toán. Luồng này **không** gửi lại lệnh giữ chỗ
và **không** đoán trạng thái: nó đọc lại từ hãng rồi đồng bộ về.

```
FE / hỗ trợ                     API                          Worker
  |                               |                              |
  |-- POST /orders/:id/retrieve ->| 202 {retrieveId, PENDING}    |
  |   (đúng session mới được)     |  (ghi retrieve_requests)     |
  |                               |                              |
  |                               |      (poll mỗi 1s)           |
  |                               |---- retrieve_requests ------>|
  |                               |      retrieveBooking()       |
  |                               |      (seam adapter, §2)      |
  |                               |                              |
  |-- GET /orders/:id ----------->| retrieveVersion /           |
  |   (poll tới khi version đổi)  | lastRetrievedAt đã đổi       |
```

Quy tắc kiến trúc (theo `docs/airdata-adapter.md` §4): **chỉ worker gọi
hãng**. API chỉ xếp yêu cầu vào `retrieve_requests`; FE chỉ đọc trạng thái
nội bộ đã chuẩn hóa qua `GET /orders/:id`.

## 2. Seam `retrieveBooking()` — fake cho Airdata Retrieve

`apps/worker/src/hold.ts` — fake stand-in cho:

- `GET /flights/booking/{bookingCode}?source=<bắt buộc>` — tra theo mã
  booking + nguồn.
- `POST /flights/booking/bookingCode` — `FindPNRRequest { bookingCode,
  contact }` — tra theo PNR/id + thông tin liên hệ.

Adapter thật thay thế hàm này; state machine, version guard, event và log
đối chiếu của worker không đổi. Ngữ nghĩa fake theo scenario (cùng "sự thật
phía hãng" với `confirmHold()`):

| Scenario | Retrieve trả về | Ghi chú |
|---|---|---|
| `success` | HELD, PNR xác định, delta 0 | Giữ chỗ tồn tại |
| `price-change` | HELD, tổng đã đổi (fare ×1,08), delta > 0 | Như lúc giữ |
| `lost-response` | **HELD** — giữ chỗ tồn tại, chỉ phản hồi bị mất | Retrieve chính là cách tìm lại giữ chỗ sau khi mất phản hồi |
| `sold-out` | REJECTED, lý do `SOLD_OUT` | Hãng từ chối |
| `rejected` | REJECTED, lý do `PROVIDER_REJECTED` | Hãng từ chối |
| `partial-return-failed` / `partial-return-unknown` | PARTIAL (outbound HELD, return REJECTED/UNKNOWN), khóa thanh toán | OTA-RT-01, xem `docs/round-trip.md` |

OTA-RT-01 (#160): đơn khứ hồi retrieve ra cả hai leg (PNR/holdCode/
tiền riêng từng chiều) và `Order.retrieveComparison` đối chiếu
khách/chặng/tiền sau khi retrieve đã áp dụng (`matched` chỉ khi mọi
leg HELD và tổng hãng xác nhận bằng tổng đơn). Đây là đối chiếu fake
phía sản phẩm; UAT Retrieve khứ hồi thật vẫn mở ở #98.

## 3. Trạng thái theo phiên bản — dữ liệu lưu vs đồng bộ nguồn

Mỗi đơn mang hai trường (trả qua `GET /orders/:id`):

| Trường | Ý nghĩa |
|---|---|
| `retrieveVersion` | Phiên bản phía nguồn của lần đồng bộ cuối đã áp dụng (`0` = chưa từng đồng bộ). |
| `lastRetrievedAt` | Thời điểm đồng bộ đó (`null` = chưa từng đồng bộ). |

**Phân biệt dữ liệu lưu với đồng bộ nguồn:** `lastRetrievedAt: null`
nghĩa là những gì bạn thấy chỉ là dữ liệu ta đã lưu lúc giữ chỗ; khác
`null` nghĩa là một lần retrieve đã xác nhận lại với hãng tại thời điểm đó.

**Quy tắc phiên bản (acceptance 1):** một lần retrieve chỉ áp dụng khi
`sourceVersion > retrieve_version` đã lưu. `sourceVersion` là lần cập nhật
cuối phía hãng của đặt chỗ đó — fake: `hold_commands.updated_at` (lần cuối
trạng thái hãng đổi); thật: `updatedAt` của booking phía Airdata. Worker
**không bao giờ** đổi `hold_commands.updated_at` khi áp dụng retrieve —
nó chính là đồng hồ phiên bản; đổi nó thì lần retrieve sau luôn trông
"mới hơn" và guard không bao giờ kích hoạt.

| Trường hợp | Kết quả |
|---|---|
| `sourceVersion` mới hơn | Áp dụng: đổi trạng thái + PNR/tổng/delta (COALESCE giữ giá trị đã có), `retrieveVersion` = `sourceVersion`, event `RETRIEVE_APPLIED`; log đối chiếu chỉ ghi khi trạng thái thật sự đổi (`UNKNOWN→HELD` → `RECONCILED`, `→REJECTED` → `REJECTED`) |
| `sourceVersion` bằng đã lưu | Đã đồng bộ rồi — bỏ qua, event `RETRIEVE_STALE` (`ALREADY_CURRENT`), không ghi đè gì |
| `sourceVersion` cũ hơn đã lưu | Sự kiện cũ đến muộn — bỏ qua, event `RETRIEVE_STALE` (`STALE`), không ghi đè gì |
| Hãng trả REJECTED nhưng đơn đã HELD | Không bao giờ hạ HELD xuống — event `RETRIEVE_STALE` (`CONFLICT_HELD`), giữ nguyên HELD (cùng guard với đường từ chối của worker, OTA-030) |
| Hai retrieve đua nhau | `UPDATE ... WHERE retrieve_version < $sourceVersion` là atomic — chỉ một bên ghi được (`rowCount` 0 → bên kia xử lý như stale) |
| Chưa có kết quả giữ chỗ (DRAFT/PENDING) | Yêu cầu đóng với `NOT_READY`, không event — khách thử lại sau khi giữ chỗ có kết quả |
| Lỗi ghi event/log | Rollback toàn bộ giao dịch (yêu cầu ở lại PENDING, đơn không đổi) — như TC-18 của OTA-029/030 |

Event `RETRIEVE_APPLIED` / `RETRIEVE_STALE` (payload: `retrieveId`,
`sourceVersion`, `storedVersion`, `reason` — không PNR, không dữ liệu hành
khách) ghi trong **cùng transaction** với lần đổi trạng thái, giống
`order_events` của OTA-029. Bảng `retrieve_requests` là append-only và là
bằng chứng kiểm thử cho mỗi lần đọc lại (`outcome`: `APPLIED` / `STALE` /
`NOT_READY`).

**Kiểm tra chủ sở hữu:** `POST /retrieve` và `GET /orders/:id` đều 404
khi sai session (như mọi endpoint đơn khác) — không bao giờ lộ đơn hay
PNR của phiên khác. Worker chỉ đọc theo `order_id` nội bộ + `client_ref`
đã lưu, không nhận PNR từ client.

## 4. Endpoint

- `POST /api/v1/orders/:orderId/retrieve` — cần CSRF như mọi POST. DRAFT
  → 409 `NOT_BOOKED` (chưa có mã hãng để đọc lại). Còn lại → 202
  `{retrieveId, orderId, status: "PENDING"}`. Gọi lại khi đang PENDING
  trả về đúng yêu cầu đó (một yêu cầu PENDING/đơn — partial unique index
  + check trong `InMemoryStore`).
- `GET /api/v1/orders/:orderId` — thêm `retrieveVersion`,
  `lastRetrievedAt` (xem §3).

## 5. Test case (định nghĩa vì TEST-CASES.md chưa được giao)

- **TC-25 — Retrieve + đọc lại đơn:**
  - Retrieve đơn HELD với `sourceVersion` mới → `RETRIEVE_APPLIED`,
    `retrieve_version` tăng, `last_retrieved_at` đổi; gọi lại → `STALE`
    (`ALREADY_CURRENT`), không đổi gì.
  - `sourceVersion` cũ hơn đã lưu → `STALE`, đơn không bị ghi đè.
  - Đơn UNKNOWN (lost-response) + retrieve trước cửa sổ đối soát 5s →
    HELD + PNR + tổng, event `RETRIEVE_APPLIED`, log `RECONCILED`.
  - Hãng trả REJECTED nhưng đơn đã HELD → giữ HELD, event `STALE`
    (`CONFLICT_HELD`).
  - Đơn PENDING → `NOT_READY`, không event; lệnh giữ vẫn được worker
    xử lý ở lượt sau.
  - Lỗi ghi event → rollback toàn bộ (yêu cầu ở PENDING, đơn không đổi).
  - API: sai session 404; DRAFT 409 `NOT_BOOKED`; gọi trùng trả cùng
    `retrieveId`; `GET` đơn mới cho `retrieveVersion: 0`,
    `lastRetrievedAt: null`.

## 6. Chưa kiểm chứng (chờ OTA-002 + sandbox Airdata)

- Mapping thật `GET /flights/booking/{bookingCode}?source=` /
  `POST /flights/booking/bookingCode` → trạng thái đặt chỗ, `updatedAt`
  (nguồn của `sourceVersion`), PNR, tổng tiền xác nhận; spec hiện để
  response `object` trống nên chưa biết tên trường thật.
- Hãng thật có thể trả trạng thái hết hạn/hủy (`EXPIRED`/`CANCELED`) —
  contract hiện chưa có trạng thái này; cần OTA riêng nếu thêm.
- `POST /booking/booking-status?key=...` trông như job đồng bộ phía
  Airdata — **không** dùng làm API reconcile của ta khi chưa hỏi rõ
  (xem `docs/airdata-adapter.md` §3.4).
- FE chưa có nút "Đọc lại đơn" — follow-up FE riêng; API đã sẵn sàng.
- Demo vẫn mặc định `PROVIDER_MODE=fake`; **không đặt vé thật, không thu
  tiền thật, không xuất vé thật** ở giai đoạn này.
