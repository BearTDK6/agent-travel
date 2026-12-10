# QA1 — Contract/API test: luồng nghiệp vụ, giá, idempotency (demo S0 HAN→SGN)

- **Người phụ trách:** qa1 (contract/API). **Mốc:** demo sếp 9h 2026-12-11 (issue #77).
- **Phạm vi:** luồng nghiệp vụ + giá + idempotency. Session/CSRF/bảo mật thuộc qa4
  (mục liên quan ở đây chỉ ghi kỳ vọng nghiệp vụ, qa4 kiểm chứng sâu).
- **Script chạy tự động:** `scripts/qa1-api-flow.mjs` (Node ≥ 18, không dependency).
- **Nền kiểm chứng:** scaffold `main@54ed782`; API của dev1 (branch `dev1-be`) chưa
  merge tại thời điểm viết. Shape dưới đây theo contract PM giao + probe thực tế
  API dev1 đang chạy local :3001 tối 2026-12-10 (xem mục 5 — có điểm FAIL thật).

## 1. Contract được kiểm chứng

| Bước | Request | Kỳ vọng |
|---|---|---|
| Tạo phiên | `GET /api/v1/session` | 200, `Set-Cookie` phiên khách (+ CSRF token nếu có) |
| Tìm chuyến | `POST /api/v1/flight-searches` `{origin, destination, departureDate, passengers:{adults,children,infants}, scenario}` | **202** `{searchId}` |
| Kết quả | `GET /api/v1/flight-searches/{searchId}` | `offers[]`, mỗi offer có `farePackages[]` với `totalPriceVnd`, `serviceFeeVnd`, `priceBreakdown[]` |
| Báo giá | `POST /api/v1/flight-quotes` `{searchId, offerId, packageId}` | quote `ACTIVE` hoặc `PRICE_CHANGED`, có `quoteId`, `totalPriceVnd`, `expiresAt` |
| Chấp thuận giá mới | `POST /api/v1/flight-quotes/{quoteId}/accept` | quote chuyển `ACTIVE` (giá mới), chỉ sau đó mới tạo được đơn |
| Tạo đơn | `POST /api/v1/orders` + header `Idempotency-Key` | **201**, đơn nháp gắn đúng quote/giá; chưa gọi provider |
| Giữ chỗ | `POST /api/v1/orders/{orderId}/book` + `Idempotency-Key` | **202**, trạng thái `PENDING` (worker xử lý bất đồng bộ) |
| Đọc đơn | `GET /api/v1/orders/{orderId}` | poll tới `HELD` (có `holdCode`, `holdUntil`) hoặc `UNKNOWN` → `HELD` khi đối chiếu xong |

Quy tắc cứng (AGENTS.md + dev prompt): giá tổng do BE tính, VND số nguyên;
chống trùng Book bằng Idempotency-Key + ràng buộc DB + `UNKNOWN` khi mất phản
hồi — không đoán PNR, không gửi lại Book khi chưa có bằng chứng.

**Định nghĩa giá (chốt để test):**
`totalPriceVnd = Σ priceBreakdown[].totalVnd + serviceFeeVnd`, và mỗi dòng
`totalVnd = unitPriceVnd × count`. Nếu BE chủ đích định nghĩa khác (vd phí đã
nằm trong breakdown), phải sửa contract + tài liệu này cùng lúc — không để FE
và QA hiểu hai kiểu.

## 2. Ma trận test

Ưu tiên: **P0** = chặn demo, **P1** = phải đạt trước khi bán thật.
Cột "Script" = `scripts/qa1-api-flow.mjs` có assert tự động hay kiểm tay.

### 2.1 Giá và gói giá

| ID | Ca | Kỳ vọng | Ưu tiên | Script |
|---|---|---|---|---|
| QA1-P01 | Mọi farePackage trong kết quả tìm | `totalPriceVnd = Σ breakdown.totalVnd + serviceFeeVnd`; mọi số là số nguyên VND ≥ 0 | P0 | ✅ assert từng gói |
| QA1-P02 | Từng dòng breakdown | `totalVnd = unitPriceVnd × count` | P0 | ✅ |
| QA1-P03 | Tìm 2 ADT + 1 CHD + 1 INF | Breakdown có đủ 3 dòng ADT/CHD/INF, `count` khớp yêu cầu; quote giữ nguyên cơ cấu khách | P0 | ✅ (mặc định script) |
| QA1-P04 | Chỉ 1 ADT | Breakdown 1 dòng ADT count=1; phí dịch vụ đúng cấu hình SystemConfig | P1 | tay |
| QA1-P05 | CHD/INF giá khác ADT | `unitPriceVnd` CHD/INF theo bảng giá fake (không bằng giá ADT trừ khi fixture khai vậy); tổng vẫn khớp P01 | P1 | tay (đối chiếu fixture) |
| QA1-P06 | Trùng số hiệu chuyến (cùng `flightNumber`, khác giờ) | Là 2 offer khác `offerId`, phân biệt được bằng giờ bay; quote theo `offerId` lấy đúng chuyến đã chọn (giờ bay trong quote = giờ của offer đó) | P0 | ⚠️ assert khi fixture có trùng; không có thì WARN |
| QA1-P07 | Cùng hạng đặt chỗ (`bookingClass` giống nhau), khác hành lý | Là 2 package khác `packageId`, `baggageKg` khác nhau, giá khác nhau tương ứng; quote theo `packageId` giữ đúng hành lý đã chọn | P0 | ⚠️ assert khi fixture có; không có thì WARN |
| QA1-P08 | FE sửa giá gửi lên (vd thêm `totalPriceVnd: 1` vào order) | BE bỏ qua/từ chối; tổng đơn = tổng quote do BE tính | P0 | tay |
| QA1-P09 | Ngày bay trong kết quả | `departureAt` đúng `departureDate` đã yêu cầu (múi giờ +07:00), `arrivalAt > departureAt` | P0 | ✅ |
| QA1-P10 | Phí dịch vụ | `serviceFeeVnd` nhất quán giữa search → quote → order; hiển thị tách dòng theo SystemConfig `serviceFeeDisplay=separate` | P1 | ✅ một phần (search=quote) |

### 2.2 Quote: hết hạn, sai phiên, đổi giá

| ID | Ca | Kỳ vọng | Ưu tiên | Script |
|---|---|---|---|---|
| QA1-Q01 | Quote luồng thường | `ACTIVE`, `totalPriceVnd` = giá package đã chọn, `expiresAt` trong tương lai | P0 | ✅ |
| QA1-Q02 | Quote hết hạn rồi tạo đơn | Bị từ chối 4xx (409/410/422) với mã lỗi rõ; không tạo đơn, không gọi provider | P0 | tay (cần đồng hồ giả/TTL ngắn — OTA-011) |
| QA1-Q03 | Quote của phiên khác (cookie khác) dùng để tạo đơn/đọc | Bị từ chối 403/404; không lộ giá/đơn của phiên kia (qa4 kiểm sâu) | P0 | tay |
| QA1-Q04 | `searchId`/`offerId`/`packageId` không tồn tại hoặc package không thuộc offer | 404/422, không tạo quote "ma" | P1 | tay |
| QA1-Q05 | Kịch bản `price-change`: tạo quote | Trả `PRICE_CHANGED` kèm giá mới (khác giá lúc tìm) — không âm thầm áp giá mới | P0 | ✅ |
| QA1-Q06 | Chưa accept mà `POST /orders` bằng quote `PRICE_CHANGED` | Bị từ chối 4xx; không có đơn nào được tạo | P0 | ✅ |
| QA1-Q07 | `POST /flight-quotes/{id}/accept` rồi tạo đơn | Accept 200, quote `ACTIVE` với giá mới; đơn tạo được và tổng đơn = giá mới đã accept | P0 | ✅ |
| QA1-Q08 | Accept hai lần / accept quote đã `ACTIVE` | Idempotent hoặc 409 rõ ràng; không đổi giá lần nữa, không tạo quote mới | P1 | tay |
| QA1-Q09 | Từ chối giá mới (không accept, tìm lại) | Quote cũ không dùng được nữa sau khi hết hạn; tìm mới ra giá hiện hành | P1 | tay |

### 2.3 Order + Idempotency

| ID | Ca | Kỳ vọng | Ưu tiên | Script |
|---|---|---|---|---|
| QA1-O01 | Tạo đơn hợp lệ | 201, có `orderId`, trạng thái nháp (chưa book), tổng = tổng quote | P0 | ✅ |
| QA1-O02 | Cùng `Idempotency-Key` + cùng payload gửi lại | Trả lại đúng đơn đã tạo (cùng `orderId`), không tạo đơn thứ hai | P0 | ✅ |
| QA1-O03 | Cùng `Idempotency-Key` + payload khác (vd khác hành khách) | **409**, không tạo đơn mới, đơn gốc không bị sửa | P0 | ✅ |
| QA1-O04 | Một quote, hai key khác nhau tạo hai đơn | Đơn thứ hai bị từ chối 409/422 — một quote chỉ một đơn | P0 | ✅ |
| QA1-O05 | Thiếu `Idempotency-Key` ở `POST /orders` | 400 (không đoán, không tự sinh key phía server) | P1 | tay |
| QA1-O06 | Hành khách không khớp cơ cấu quote (thiếu/thừa ADT-CHD-INF) | 422, không tạo đơn | P1 | tay |
| QA1-O07 | Đọc đơn bằng phiên khác | 403/404 (qa4 kiểm sâu) | P0 | tay |
| QA1-O08 | Tải lại trang / GET đơn nhiều lần | Chỉ đọc, trạng thái và số lần Book không đổi | P0 | ✅ một phần (GET lặp khi poll) |

### 2.4 Book + UNKNOWN

| ID | Ca | Kỳ vọng | Ưu tiên | Script |
|---|---|---|---|---|
| QA1-B01 | Book đơn nháp | 202 `PENDING`; poll `GET /orders/{id}` → `HELD` kèm `holdCode` + `holdUntil` trong tương lai | P0 | ✅ |
| QA1-B02 | Book hai lần cùng key (double-click / retry mạng) | Cùng một lệnh Book: cùng `orderId`, một `holdCode` duy nhất, không giữ chỗ trùng | P0 | ✅ |
| QA1-B03 | Book lại bằng key khác khi đơn đã `HELD` | Không tạo lệnh Book thứ hai (409 hoặc trả trạng thái hiện tại); `holdCode` không đổi | P0 | ✅ |
| QA1-B04 | Cùng key book nhưng payload khác | 409 | P1 | tay |
| QA1-B05 | Kịch bản `lost-response`: mất phản hồi provider | Đơn qua `UNKNOWN` (hiển thị "đang xác minh"), **không** tự gửi lại Book, không đoán `holdCode` khi chưa có bằng chứng | P0 | ✅ (poll nhanh, ghi nhận chuyển trạng thái) |
| QA1-B06 | Đối chiếu sau `UNKNOWN` (fake tra theo `clientRef`) | Chuyển `HELD` với `holdCode`/`holdUntil` thật từ provider; chỉ một hold duy nhất | P0 | ✅ |
| QA1-B07 | Trong lúc `UNKNOWN` mà bấm Book lại | Bị chặn/trả trạng thái hiện tại; số lệnh Book thực tế vẫn = 1 | P0 | tay (phụ thuộc thời điểm UNKNOWN) |
| QA1-B08 | Provider từ chối rõ ràng (hết chỗ) | Trạng thái thất bại phân biệt với `UNKNOWN`; được phép tìm/quote lại, không kẹt "đang xác minh" | P1 | tay |
| QA1-B09 | Worker restart giữa chừng | Đọc trạng thái đã ghi, không gửi lại Book đã gửi (dev3/worker) | P1 | tay |

## 3. Cách chạy script

```bash
# API + worker đang chạy (docker compose up --build, hoặc pnpm dev)
node scripts/qa1-api-flow.mjs                 # API_BASE mặc định http://localhost:3001
API_BASE=http://localhost:3000 node scripts/qa1-api-flow.mjs   # qua web proxy
```

- Script giữ cookie phiên (và CSRF token nếu API cấp), chạy 3 luồng:
  `success` (gồm idempotency order/book), `price-change`, `lost-response`.
- In `PASS`/`FAIL`/`WARN` từng assert + tổng kết. Exit code: `0` đạt
  (WARN không chặn), `1` có FAIL, `2` không gọi được API.
- Biến môi trường: `API_BASE`, `QA1_ORIGIN`/`QA1_DESTINATION` (HAN/SGN),
  `QA1_DEPARTURE_DATE` (mặc định +14 ngày), `QA1_ADULTS/CHILDREN/INFANTS`
  (mặc định 2/1/1), `QA1_SCENARIO_SUCCESS/PRICE_CHANGE/LOST_RESPONSE`
  (mặc định `success`/`price-change`/`lost-response` — đổi nếu dev1 đặt tên khác),
  `QA1_POLL_TIMEOUT_MS` (mặc định 30000).
- Dữ liệu hành khách trong script là dữ liệu giả (`example.com`), không PNR thật.

## 4. Giả định cần dev1 xác nhận khi merge

1. Tên scenario fake: `success` / `price-change` / `lost-response` (script đổi
   được qua env nếu khác).
2. Payload `POST /orders`: script gửi `{quoteId, passengers:[{type, firstName,
   lastName, dateOfBirth}], contact:{name,email,phone}, termsAccepted:true}`
   (hàm `buildOrderPayload` là điểm sửa duy nhất nếu schema khác; validator
   strict reject field lạ sẽ lộ ngay ở assert O01).
3. `POST /orders/{id}/book` payload rỗng `{}` + `Idempotency-Key`.
4. Trạng thái đơn: nháp → `PENDING` → (`UNKNOWN`) → `HELD`; script chấp nhận
   thêm biến thể chữ thường/`DRAFT`/`CREATED` ở bước nháp nhưng `HELD`/`UNKNOWN`
   phải đúng tên contract.
5. Lỗi nghiệp vụ trả 4xx kèm body JSON; script không assert mã lỗi cụ thể
   ngoài 409 cho idempotency khác payload (QA1-O03).

## 5. Kết quả probe thực tế tối 2026-12-10 (API dev1 chạy local :3001, chưa merge)

Probe tay bằng curl trước khi viết script (API sau đó restart nên chưa probe
được orders/book). Đây là trạng thái WIP của dev1, ghi lại để đối chiếu khi merge:

| Điểm | Quan sát | Đánh giá |
|---|---|---|
| `GET /api/v1/session` | 200 `{sessionId, serverTime}` + `Set-Cookie` | ✅ |
| `POST /flight-searches` | 202 `{searchId}` | ✅ |
| `GET /flight-searches/{id}` | `COMPLETED`, offers VN213/VJ123, gói cùng hạng `E` khác hành lý 0kg/23kg | ✅ QA1-P07 có fixture |
| Trùng số hiệu | Chưa có 2 offer cùng `flightNumber` | ⚠️ QA1-P06 chưa kiểm được |
| Giá | `totalPriceVnd=1.450.000` = Σ breakdown, `serviceFeeVnd=50.000` đứng riêng → tổng ≠ breakdown + phí | ❌ QA1-P01 (theo định nghĩa mục 1) |
| Hành khách | Gửi 2 ADT/1 CHD/1 INF nhưng breakdown chỉ 1 dòng ADT count=1; quote trả `passengers {1,0,0}` | ❌ QA1-P03 |
| Ngày bay | Gửi `departureDate=2026-12-20`, offer bay `2026-12-17` | ❌ QA1-P09 |
| Quote | 201 `ACTIVE`, `expiresAt` +15 phút, snapshot offer | ✅ QA1-Q01 |
| Quote sai phiên | Không cookie vẫn tạo được quote từ `searchId` của phiên khác | ❌ QA1-Q03 (báo qa4/dev1) |
| Orders/book/UNKNOWN | API restart giữa probe, chưa kiểm chứng | ⏳ chờ dev1 merge rồi chạy script |

**Kết luận qa1:** script + ma trận sẵn sàng làm cổng kiểm chứng ngay khi dev1
merge `dev1-be` (và worker dev3) vào `main`. Các FAIL ở mục 5 là lỗi WIP đã
biết, không phải lỗi script; chạy lại script sau merge để xác nhận đã sửa.
