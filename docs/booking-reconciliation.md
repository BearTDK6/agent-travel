# Tích hợp tạo giữ chỗ — OTA-030 (#31)

> Gửi mã tham chiếu, lưu từng PNR, thời hạn, chênh giá và phản hồi không rõ.
> Phụ thuộc: OTA-002 (#3, Airdata adapter — vẫn mở, chưa có sandbox/quyền
> book thật), OTA-029 (#30, đã đóng: chống đặt trùng + outbox `order_events`).

## 1. Mô hình xác nhận giữ chỗ

Worker không gọi thẳng provider trong transaction: sau khi claim lệnh, nó gọi
`confirmHold()` trong `apps/worker/src/hold.ts` — **đây là seam để adapter
Airdata thật thay thế** (sau này: `POST /flights/book` → PNR / thời hạn /
tổng tiền đã xác nhận, hoặc từ chối). State machine, event và log đối chiếu
của worker không đổi khi thay adapter.

Ngữ nghĩa fake theo scenario (mô phỏng lỗi, không đặt vé thật):

| Scenario | Kết quả | Ghi chú |
|---|---|---|
| `success` | HELD, PNR xác định, delta 0 | Tổng xác nhận = tổng lúc đặt |
| `price-change` | HELD, PNR xác định, delta > 0 | Hãng đổi giá **thêm một lần nữa lúc giữ** (sau lần đổi lúc báo giá mà khách đã chấp thuận): fare ×1,08, phí không đổi, làm tròn 1.000đ — cùng quy tắc với đổi giá lúc báo giá (`docs/pricing-rules.md`). Delta ghi lại chính là lần đổi thứ hai này. |
| `lost-response` | UNKNOWN → đối soát → HELD | Không đoán, không gửi lại; đối soát theo `client_ref` |
| `sold-out` | REJECTED, lý do `SOLD_OUT` | Hết chỗ giữa lúc báo giá và lúc giữ |
| `rejected` | REJECTED, lý do `PROVIDER_REJECTED` | Hãng từ chối giữ chỗ |

`rejected` là scenario mới (search/báo giá chạy như `success`, chỉ worker
từ chối lúc giữ) — cần nó vì `sold-out` đã bị chặn từ bước báo giá (409)
nên không bao giờ tới được bước giữ chỗ qua luồng API bình thường. Worker
vẫn map cả `sold-out` → REJECTED để phòng trường hợp đơn mang scenario đó
lọt tới worker bằng đường khác.

## 2. Dữ liệu lưu trên đơn (`orders`)

| Cột | Ý nghĩa |
|---|---|
| `pnr` | Mã đặt chỗ (PNR) hãng cấp. Fake: xác định từ `client_ref` (`pnrFor`: sha256("pnr:" + client_ref), 6 ký tự không gây nhầm lẫn) nên đối soát luôn tái tạo đúng PNR, không tạo thêm đặt chỗ. |
| `booked_total_price_vnd` | Tổng tiền hãng xác nhận lúc giữ. |
| `price_delta_vnd` | `booked − tổng lúc đặt` (0 khi hãng xác nhận đúng giá; > 0 khi đổi giá lúc giữ). |
| `hold_code` / `hold_until` | Đã có từ S0: mã giữ chỗ nội bộ + hạn giữ 2 giờ. |

Ba cột mới đều NULL cho đơn tạo trước OTA-030 hoặc chưa tới bước giữ.
`GET /api/v1/orders/:id` trả cả ba trường (đúng session mới xem được).
FE hiển thị PNR + tổng tiền hãng xác nhận khi có chênh giá.

## 3. Log đối chiếu an toàn (`reconciliation_log`)

Bảng append-only, một dòng cho **mỗi** kết quả giữ chỗ, ghi trong **cùng
transaction** với lần đổi trạng thái (giống `order_events` của OTA-029):
lỗi ghi log → rollback toàn bộ, đơn ở nguyên trạng thái cũ.

| Cột | Ý nghĩa |
|---|---|
| `order_id`, `command_id` | Đơn + lệnh giữ chỗ |
| `outcome` | `HELD` / `REJECTED` / `UNKNOWN` / `RECONCILED` |
| `reference_hash` | **sha256 của mã tham chiếu, không phải mã tham chiếu.** HELD/RECONCILED: hash của PNR; UNKNOWN/REJECTED: chưa có PNR nên hash của `client_ref`. Đối soát với hãng bằng cách hash mã phía hãng rồi so sánh — log không bao giờ lộ mã đặt chỗ dùng được (theo quy tắc "log phải che PNR" trong AGENTS.md). |
| `price_delta_vnd` | Chênh giá đã xác nhận; NULL khi không có giá xác nhận (UNKNOWN, REJECTED) |
| `note` | Ghi chú tiếng Việt / mã lý do (`SOLD_OUT`, `PROVIDER_REJECTED`) |
| `checked_at` | Thời điểm ghi |

Đọc qua `GET /api/v1/orders/:orderId/reconciliation` (đúng session mới
được, sai session 404 như `GET /orders/:id`). Không có endpoint ghi tay —
log chỉ worker ghi.

Song song, worker vẫn ghi `order_events` (OTA-029): `BOOK_HELD`,
`BOOK_UNKNOWN`, `BOOK_RECONCILED` như cũ, thêm `BOOK_REJECTED`
(payload: `commandId`, `scenario`, `reason` — không PNR, không dữ liệu
hành khách, giống quy tắc payload của OTA-029).

## 4. Test case (định nghĩa vì TEST-CASES.md chưa được giao)

- **TC-19 — HELD + PNR + hạn + delta 0:** scenario `success` → đơn HELD,
  `pnr` đúng `pnrFor(client_ref)`, `hold_until` = lúc giữ + 2h,
  `booked_total_price_vnd` = tổng lúc đặt, `price_delta_vnd` = 0, event
  `BOOK_HELD`, log `HELD` với hash = sha256(PNR).
- **TC-20 — REJECTED:** scenario `rejected` (và `sold-out` nếu lọt tới
  worker) → đơn REJECTED, không PNR/mã giữ, lệnh DONE, event
  `BOOK_REJECTED` + log `REJECTED` (hash của `client_ref`, delta NULL),
  API trả `nextStep` "Hãng đã từ chối giữ chỗ…", FE hiển thị nhánh cảnh báo.
- **TC-21 — Chênh giá lúc giữ:** scenario `price-change` → đơn HELD với
  `booked_total_price_vnd` = làm tròn((tổng − phí) × 1,08) + phí,
  `price_delta_vnd` = chênh lệch, log `HELD` ghi đúng delta, event
  `BOOK_HELD` không đổi.
- **TC-22 — UNKNOWN → đối soát:** scenario `lost-response` → đơn UNKNOWN,
  log `UNKNOWN` (hash của `client_ref`); sau ~5s đối soát → HELD với PNR
  + tổng/hạn như TC-19, event `BOOK_RECONCILED`, log `RECONCILED`. Không
  gửi lại lệnh giữ trong suốt quá trình.
- **TC-18 (mở rộng):** lỗi ghi log đối chiếu → rollback toàn bộ giao dịch
  (đơn ở PENDING, không event mồ côi) — kiểm chứng bằng FakeDb
  `failOn: "reconciliation_log"`.

## 5. Chưa kiểm chứng (chờ OTA-002 + sandbox Airdata)

- Mapping thật `POST /flights/book` → PNR, thời hạn giữ, tổng tiền xác nhận
  của Airdata; ý nghĩa `fareValue`/`fareType` rỗng và `noRefund` mâu thuẫn
  (đã ghi trong `docs/airdata-adapter.md` §8) có thể đổi cách tính delta.
- Hãng thật có thể từ chối với mã lỗi riêng (không chỉ hết chỗ) — cần bảng
  mã lỗi → `reason` khi có sandbox.
- Hủy/đổi sau khi giữ (cancel/modify) chưa thuộc OTA-030.
- Demo vẫn mặc định `PROVIDER_MODE=fake`; **không đặt vé thật, không thu
  tiền thật, không xuất vé thật** ở giai đoạn này.
