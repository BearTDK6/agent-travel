# FakeFlightProvider (OTA-006, #7)

Nguồn chuyến bay duy nhất hiện có là **FakeFlightProvider** xác định
(deterministic): cùng đầu vào luôn cho cùng bộ dữ liệu giả, chạy lặp
ổn định cho demo S0 và test. Chưa có adapter BGT/Airdata thật cho
đặt vé (OTA-002) — không đặt vé thật, không thu tiền thật.

## Cấu hình production từ chối fake

- `PROVIDER_MODE` không đặt / rỗng / `fake` → fake (dev/test/demo).
- Giá trị khác (`airdata-dev`, `bgt`, …) → API và worker **từ chối
  khởi động**: không phục vụ dữ liệu giả dưới nhãn nguồn thật.
- `NODE_ENV=production` + fake → **từ chối khởi động**, trừ khi đặt
  đúng `ALLOW_FAKE_FLIGHT_PROVIDER_DEMO=true`. Đây là opt-in demo
  tường minh: `docker-compose.yml` đặt sẵn cho demo nội bộ (#77/#78,
  chạy `NODE_ENV=production`). **Không bao giờ đặt cờ này trên môi
  trường bán thật** — khi chưa nối nguồn thật, từ chối khởi động là
  trạng thái an toàn.
- Cả API (`createApp`) và worker (`main`) đều kiểm tra fail-fast;
  nhãn `providerMode` ở `/health`, sample và `workerStatus` lấy từ
  mode đã resolve, không lấy nguyên văn biến môi trường.

Cùng mẫu với cổng thanh toán giả (OTA-053) và xuất vé giả (OTA-056).

## Kịch bản mô phỏng

Kịch bản chọn qua trường `scenario` khi tìm chuyến (chỉ có ý nghĩa
với fake provider):

| Kịch bản | Hành vi |
|---|---|
| `success` | Tìm → báo giá → giữ chỗ HELD, đọc lại được đơn |
| `price-change` | Báo giá đổi giá (+~8%, làm tròn 1.000 VND), khách phải xác nhận giá mới mới giữ được |
| `sold-out` | Hết chỗ ở bước báo giá (409 `SOLD_OUT`) / giữ chỗ bị từ chối |
| `rejected` | Nguồn từ chối giữ chỗ |
| `lost-response` | Mất phản hồi giữ chỗ → `UNKNOWN`, đối soát theo `client_ref` ra HELD, không gửi lại Book |
| `lost-response-unresolved` | Đối soát chưa kết luận được → giữ `UNKNOWN`/hỗ trợ xử lý, không đoán PNR |
| `partial-return-failed` | Chiều đi giữ được, chiều về bị từ chối → `PARTIAL` |
| `partial-return-unknown` | Chiều đi giữ được, chiều về chưa rõ kết quả → `PARTIAL` (OTA-RT-01) |
| `schedule-changed` | Giờ bay thay đổi sau giữ chỗ, chặn thanh toán tới khi khách xác nhận |

- **Tìm chuyến:** lịch giả cố định 5 chuyến (gồm VN210 hai giờ khác
  nhau, VJ120 hai gói cùng booking class) trong `apps/api/src/domain.ts`;
  giá theo tuyến xác định bằng hash, ADT 100% / CHD 75% / INF 10%.
  Khứ hồi (OTA-RT-01): chiều về cùng template với chiều đi, bay
  ngược tuyến vào `returnDate`; phí dịch vụ tính một lần/đơn — xem
  `docs/round-trip.md`.
- **Phản hồi chậm:** `FAKE_PROVIDER_LATENCY_MS` (OTA-067, mặc định 0)
  cộng độ trễ giả lập vào đường tìm chuyến của fake provider để đo
  hiệu năng/quota.
- **Đọc lại:** worker đối soát/đọc lại trạng thái giữ chỗ theo
  `client_ref` (`apps/worker/src/hold.ts`), không bao giờ gửi lại
  Book khi chưa có bằng chứng.

## Kiểm chứng

- `apps/api/test/provider-mode.test.ts`: ma trận env production/demo,
  fail-fast ở `createApp`, `fakeOffers` lặp lại giống hệt nhau.
- `apps/worker/test/provider-mode.test.ts`: cùng guard phía worker.
- Kịch bản end-to-end: `apps/api/test/app.test.ts`, test worker
  `hold`/`exception-handling`, kịch bản demo ở `docs/demo-script.md`.
