# Dữ liệu chuẩn kiểm thử (OTA-011, #12)

Một nguồn dữ liệu giả dùng chung cho dev/QA, thay cho việc mỗi test tự
chế khách/liên hệ/ngày bay: `packages/contracts/src/fixtures.ts`, import
qua subpath **`@ota/contracts/fixtures`** (chỉ cho test/demo — không
import từ entry chính nên không vào bundle web/production).

## Có gì

- **Khách mẫu** — `fixturePassenger(type, departureDate)` /
  `fixturePassengers(counts, departureDate)`: tên giả, ngày sinh suy từ
  ngày bay nên luôn đúng băng tuổi tại ngày bay (ADT 30, CHD 7, INF 1;
  luật server OTA-033: ADT ≥12, CHD 2–11, INF <2), INF tự liên kết
  người lớn riêng. Liên hệ mẫu `FIXTURE_CONTACT`: email
  `@example.com` (domain dành riêng), SĐT `0900000000` rõ ràng là giả.
  Không PNR/OTP/secret/dữ liệu khách thật ở bất kỳ đâu trong module.
- **Bảng giá chuẩn** — `FIXTURE_FARE_TABLE`: lịch HAN→SGN của
  FakeFlightProvider (5 chuyến, gồm ca khó VN210 trùng số hiệu khác
  giờ, VJ120 hai gói cùng booking class `E` khác hành lý) +
  `FIXTURE_FARE_RATIOS` (ADT 100% / CHD 75% / INF 10%, làm tròn
  1.000 VND) và `fixtureUnitFareVnd()`. Phí dịch vụ **không** nằm
  trong fixture: đó là cấu hình vận hành thuộc `SystemConfig`
  (quyết định PO 2026-12-10); test chỉ chốt bất biến
  `totalPriceVnd = Σ priceBreakdown + serviceFeeVnd`.
- **Đồng hồ giả** — `FakeClock`: `now()/nowIso()/advance()/set()` và
  `departureDate(daysAhead = 14)` cho ngày bay tương đối xác định.
  Đồng hồ không vá global; code đọc giờ tường trực tiếp được kiểm
  bằng ngày tương đối suy từ đồng hồ này.
- **Tình huống provider lỗi** — `FIXTURE_SCENARIOS`: đủ 8 kịch bản của
  FakeFlightProvider (OTA-006) kèm kỳ vọng hợp đồng (giai đoạn lộ diện,
  trạng thái đơn kỳ vọng, mã lỗi API nếu có): 1 thành công
  (`success` → HELD) và 7 thất bại (`price-change`, `sold-out`,
  `rejected`, `lost-response`, `lost-response-unresolved`,
  `partial-return-failed`, `schedule-changed`). Chi tiết hành vi:
  `docs/fake-flight-provider.md`.

## Kiểm chứng

- `packages/contracts/test/fixtures.test.ts` — xác định, băng tuổi
  (kể cả 29/2), VND nguyên, không dữ liệu thật trong nguồn fixture.
- `apps/api/test/ota011-contract.test.ts` — hợp đồng thật trên
  FakeFlightProvider + API in-memory: bảng giá chuẩn khớp
  `fakeOffers()` từng chuyến/gói/đơn giá; ví dụ **thành công**
  (khách ADT+CHD+INF: search → quote `ACTIVE` → đơn `DRAFT`); ví dụ
  **thất bại** (`sold-out` 409 `SOLD_OUT`, `price-change` chưa chấp
  nhận 422 `PRICE_NOT_ACCEPTED` rồi chấp nhận tạo được đơn, khách sai
  băng tuổi 400) — mọi lỗi đúng shape
  `{code, message, traceId, action, retryable}`.

Lưu ý chạy test: `@ota/contracts` được tiêu thụ qua `dist/`, nên build
contracts trước khi chạy test của app (CI đã làm vậy:
`pnpm --filter @ota/contracts build`).

## Quy tắc

- Chỉ dữ liệu giả trong fixture/test/issue/log; không bao giờ chép dữ
  liệu khách thật, PNR/OTP thật hay secret vào đây.
- Provider giả đổi lịch/giá thì cập nhật `FIXTURE_FARE_TABLE` cùng lúc
  — test hợp đồng sẽ đỏ nếu hai bên lệch nhau.
- Không hard-code thương hiệu/phí/kênh hỗ trợ vào fixture; đọc từ
  `SystemConfig` qua `GET /api/v1/system-config`.
