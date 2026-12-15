# Airdata adapter — nghiên cứu tích hợp (OTA-002 / OTA-016)

> Trạng thái: mục 1–9 là nghiên cứu/kiểm chứng runtime; **mục 10 là
> provider `airdata-dev` đã triển khai (#162)**. Mặc định vẫn
> `PROVIDER_MODE=fake`; chỉ bật airdata-dev thủ công bằng env.
> Không có API key nào trong tài liệu này. Key chỉ được cấp qua kho bảo
> mật/biến môi trường khi PM xác nhận (xem mục 6).

## 1. Nguồn và phạm vi đã kiểm chứng

- Swagger công khai do PO cung cấp:
  `https://api-dev.airdata.site/retail/swagger/`
  ("SF Airdata API retail Swagger API Documentation", version `1.0.0`,
  OpenAPI `3.0.0`, môi trường **dev**).
- Cách đọc không-auth (2026-12-10): trang Swagger UI tải được không cần
  đăng nhập; spec OpenAPI nhúng trong file init của Swagger UI
  (`swagger-ui-init.js`, trường `swaggerDoc`) nên đọc được toàn bộ
  **32 path / 33 operation** và schema mà không cần key.
- **Chưa** gọi bất kỳ endpoint nghiệp vụ nào (kể cả search có auth, và
  tuyệt đối chưa book/issue/hold). Mọi kết luận dưới đây là từ spec,
  chưa có bằng chứng runtime.
- Base URL theo `servers` trong spec: `https://api-dev.airdata.site/retail/api`
  (server thứ hai trong spec là localhost của phía Airdata, bỏ qua).
  Mọi path ở mục 3 là tương đối so với base này.

Giới hạn của spec: hầu hết operation chỉ khai báo response `200`
(31/33; còn lại `201`), **không khai báo mã lỗi** (400/401/403/404/409/429/5xx),
và nhiều response để schema `object` trống (book, retrieve, ancillary,
fare-rules, cheapest-fare). Schema `FlightCreateBookingRes`/`BookingInfo`
có tồn tại trong components nhưng không được gắn vào response của
`POST /flights/book`. Vì vậy mapping ở mục 4–5 là thiết kế dự kiến,
phải kiểm chứng bằng sandbox sau khi có key qua kho bảo mật.

## 2. Auth scheme (theo spec, không ghi giá trị)

Hai scheme trong `components.securitySchemes`:

| Scheme | Kiểu | Cách gửi | Dùng cho |
|---|---|---|---|
| `APIKey` | `apiKey`, `in: header` | Header **`ad-api-key: <key>`** | Toàn bộ endpoint Flight/Booking/Order/Metadata/Domain/User/FE Config |
| `BearerToken` | `http`, `scheme: bearer`, `bearerFormat: JWT` | Header `Authorization: Bearer <jwt>` | Chỉ nhóm `/configs/*` (vận hành nội bộ Airdata: expire, keys, log-level, test) — **ngoài phạm vi tích hợp OTA** |

Quy tắc phía ta:

- Key retail chỉ đọc từ biến môi trường/secret store `AIRDATA_API_KEY`
  (mục 6), không hard-code, không commit, không log, không đưa vào
  `SystemConfig`/`GET /api/v1/system-config`, không gửi xuống FE.
- Chưa rõ: key gắn với agency nào, quyền theo endpoint (search-only hay
  cả book), hạn dùng/rotate, IP allowlist, quota — xem câu hỏi mục 7.
- Key PO từng dán trong chat coi như đã lộ: **không dùng**; PM lấy key
  mới qua link bảo mật và nạp vào kho bảo mật trước khi gọi có auth.

## 3. Endpoint chính theo spec

### 3.1 Search

`POST /flights/search` — "Search flight", auth `ad-api-key`.

Request `FlightSearchReq` (bắt buộc: `adult`, `child`, `infant`, `type`, `flights`):

- `adult` (number, min 1), `child`, `infant` (number).
- `type`: `OW` | `RT` | `MC` (một chiều / khứ hồi / nhiều chặng).
- `flights[]`: `FlightRequest { startPoint*, endPoint*, departDate*, returnDate }`
  (mã sân bay + ngày; định dạng ngày chưa ghi trong spec).
- Tuỳ chọn: `currency` (`VND`|`USD`), `airlines[]`, `sources[]`
  (`QH|VJ|VU|1G|VN1A|VN1A_MT|9G`), `promoCodes[] {source, code}`,
  `contentSource` (`GDS`|`NDC`), `numberOfStop`,
  `isGroupedItineraryResponse`, `cabinPreference {cabin: ECONOMY|PREMIUM_ECONOMY|BUSINESS|FIRST, preferenceType}`.

Response `200 FlightSearchRes { domestic, flightSearch, itineraries[] }`:

- `itineraries[].trips[]` (`TripInfo`): `itinerary`, `currency`, `operator`,
  `source`, **`clientId`** (định danh hành trình phía Airdata — cần giữ lại
  để book), `segments[]`.
- `segments[]` (`Segment`): `flightId`, `itineraryId`, `airline`,
  `departure`/`arrival` (Airport), `flightNumber`, `duration`, `stopPoint`,
  `groupClass`, `bookingClass`, `flightValue`, `subSegments[]`, và `fare`.
- `fare` (`Fare`): giá theo loại khách `fareAdult/Child/Infant`,
  `tax*`, `discount*`, `surcharge*`, `total*` (number), `fareType`,
  `fareBasisCode`, `bookingClass`, `groupClass`, `noRefund`,
  `seatAvailable`, `bagWeight(+Unit)`, `fareValue`, `baggageAllowances[]`.

Ngoài ra spec có luồng search bất đồng bộ kiểu "operation" (chưa rõ khi
nào dùng thay cho POST đồng bộ):

- `GET /flights/search/{searchId}` → `FlightSearchV2OperationRes`
  (`operationId`, `status` (string, không enum), `pollingInterval`,
  `resources[]`, `completedJobs/numberOfJobs`, …).
- `GET /flights/search/resources/{resourceId}` → `FlightSearchV2ItineraryRes`.
- `GET /flights/cheapest-fare?departure&arrival&startDate&endDate` →
  `object` (chưa khai báo schema) — chỉ hợp cho hiển thị giá rẻ nhất,
  không thay quote.

### 3.2 Quote / fare-rules / ancillary (không có endpoint "quote" riêng)

Spec **không có** endpoint quote/price-check tách riêng kiểu
"re-price trước khi book". Các endpoint gần nhất:

- `POST /flights/fare-rules` — body `GetFareRulesReq { source* (enum nguồn), fareValue }`
  → `object`. Lấy điều kiện vé theo segment/`fareValue`.
- `POST /flights/list-ancillary` — body `ListAncillaryRequest
  { source, pnrNumber, paxList*, itineraries* }` → `object`
  (hành lý/dịch vụ bổ trợ; có thể gọi theo PNR sau book).
- `POST /flights/check-passengers-name` — kiểm tra tên khách (schema
  `CheckPassengerNameReq`).
- `GET /flights/promotions/available` — khuyến mãi khả dụng.

Hệ quả thiết kế: "quote" nội bộ của ta (giá chốt + hạn quote) phải tự
đóng gói từ kết quả search (`clientId`, `fareValue`, `segmentValue`,
fare breakdown) và **kiểm chứng lại giá tại thời điểm book**; nếu book
trả giá khác/`priceHold` khác quote thì xử lý như `PRICE_CHANGED`
(không tự ý giữ giá mới). Cần đối tác xác nhận `fareValue`/`clientId`
sống bao lâu và book có re-price hay không (mục 7).

### 3.3 Book (create booking / hold)

`POST /flights/book` — "Create booking", auth `ad-api-key`.

Request `FlightCreateBookingReq`
(bắt buộc: `flightType`, `type`, `paxLists`, `itineraries`, `paxContactInfo`):

- `flightType`: `OW|RT|MC`; `type`: string tự do (**chưa rõ giá trị hợp lệ**).
- `itineraries[]` (`BookingReqItinerary`, bắt buộc `source`, `clientId`):
  `airline`, `itineraryId`, `fareBreakdowns[] {paxType, netFare, tax, total, fareValue}`,
  `segments[]` (`SegmentsInfo`: `leg`, `airline`, `airCraft`, `departure`,
  `arrival`, `departureTime`, `arrivalTime`, `flightNumber`, `fareType`,
  `fareBasisCode`, `bookingClass`, `groupClass`, `marriageGrp`,
  `segmentValue`, `status: NN|LL|DS`, …), `discountInfo`, `paxSeat[]`, `paxssr[]`.
  → Book yêu cầu **gửi lại gần như toàn bộ hành trình + giá** lấy từ
  search, không chỉ gửi một offer id. Adapter phải lưu snapshot search
  phía server; tuyệt đối không tin giá/hành trình do FE gửi lên.
- `paxLists[]` (`BookingPaxInfo`, bắt buộc `firstName`, `lastName`,
  `title: MR|MRS|MS|MSTR|MISS`, `paxType: ADULT|CHILD|INFANT`):
  `birthday`, `paxId`, `parentPaxId` (INF gắn ADT), `PaxDocuments[]`,
  `pricingInfo {currency, netFare, tax, total}`, `customFeeService`.
- `paxContactInfo` (`PaxContactInfo`, bắt buộc `gender`, `fullName`,
  `phoneNumber`, `email`; thêm `address`, `note`).
- Tuỳ chọn: `promoCodes[]`, `airlineContact`, `assignAgencyPayable`,
  `paymentType: OFFICE|HOME|QR`, `paymentAddress`, `bookingInvoice`,
  `splitItineraries`, `platingAirline`.
- **Không thấy** trường idempotency/client-reference của phía ta
  (không `clientRef`, không header Idempotency-Key trong spec).
  `clientId` là của Airdata (từ search), không phải khóa chống trùng của ta.

Response khai báo `200 object` (trống). Schema ứng viên trong components:

- `FlightCreateBookingRes { booking: BookingInfo }`.
- `BookingInfo`: `bookingId`, `pnr`, `bookingCode` (ở `Booking`),
  `bookingStatus`/`statusCode` (string, **không enum**), `source`,
  `clientId`, `agency`, `signBook`, **`timeHold`**, `priceHold`,
  `isPaidFull`, `paxLists[]` (kèm `eticket[]`), `itineraries[]`,
  `priceQuotes[]`, `payments[]`, `eTickets[]`, `externalTickets[]`, …
- `Booking`: `id`, `bookingStatus`, `bookingCode`, `source`, `isDraft`,
  `isSendMailHold`, `timeHold`, `itineraries[]`, `paxLists[]`,
  `roundtripBooking`, `multiCityBookings[]`.

Sự hiện diện của `timeHold`/`isSendMailHold`/`priceHold` gợi ý book tạo
**hold có hạn** (không xuất vé ngay), nhưng spec không nói: `timeHold`
là deadline tuyệt đối hay độ dài, múi giờ/định dạng, hết hạn thì sao,
và book có trừ tiền/nợ agency ngay không. Đây là câu hỏi chặn (mục 7).

### 3.4 Retrieve booking

- `GET /flights/booking/{bookingCode}?source=<bắt buộc>` → `object`.
  Tra theo mã booking + nguồn (`source` là string tự do ở đây).
- `POST /flights/booking/bookingCode` — "Find by pnr or id and contact",
  body `FindPNRRequest { bookingCode*, contact* }` → `object`.
  Tra theo PNR/id + thông tin liên hệ.
- `GET /order/{id}` → `Order` (đơn phía Airdata: `paymentStatus:
  PENDING_PAYMENT|DONE|CANCELED|CONFIRMING`, `paymentCode/Amount`,
  `bookings[]`, QR/bank fields…). `POST /order/{id}/notify-booking`,
  `POST /order/update-topup-status` là luồng thanh toán/topup của Airdata.
- `POST /booking/booking-status?key=<bắt buộc>&limit` — "Update booking
  status" (có vẻ là job/cron đồng bộ trạng thái phía Airdata, tham số
  `key` chưa rõ; **không** dùng làm API reconcile của ta khi chưa hỏi rõ).
  Kèm `POST /booking/send-mail`, `POST /booking/send-submit-booking-mail`.

Retrieve là đường reconcile chính khi mất phản hồi book — nhưng chỉ tra
được khi đã biết `bookingCode`/PNR. Nếu book timeout trước khi nhận mã,
spec không cho cách tra theo tham chiếu của ta → rủi ro `UNKNOWN` kéo dài
(mục 5, 7).

### 3.5 Issue / cancel / refund — không có trong spec

- **Không có** endpoint issue/ticket, cancel booking, void, refund,
  change trong 32 path đã đọc. `eTickets`/`externalTickets`/`eticket[]`
  chỉ xuất hiện như trường dữ liệu trong response booking.
- `Order.paymentStatus` có `CANCELED` nhưng đó là trạng thái thanh toán
  của order, không phải API hủy PNR.
- Kết luận: với spec hiện tại, phạm vi tích hợp khả thi tối đa là
  **search → book/hold → retrieve**. Xuất vé/hủy/hoàn cần đối tác cung
  cấp thêm API hoặc quy trình thủ công qua agency (câu hỏi chặn, mục 7).
  Feature flag `ticketing`/`payment` nội bộ giữ `false`.

### 3.6 Metadata phụ trợ

`GET /metadata/airports-iata`, `/metadata/airports-iata/codes`,
`/metadata/airports/group`, `/metadata/available-distributor`,
`/metadata/country_name`, `GET /fe_configs`, `GET /domains`,
`GET /flights/employees/me` — chỉ dùng khi cần đối chiếu sân bay/nguồn;
không đưa cấu hình Airdata xuống FE thay `SystemConfig` của ta.

## 4. Mapping sang contract nội bộ `/api/v1`

Contract nội bộ hiện tại (demo fake, giữ nguyên cho FE):
`GET /api/v1/session`, `GET /api/v1/system-config`, `GET /api/v1/airports`,
`POST /api/v1/flight-searches` (202 `{searchId}`),
`GET /api/v1/flight-searches/:searchId` (`offers[].farePackages[]`,
`totalPriceVnd`, `serviceFeeVnd`, `priceBreakdown[]`),
`POST /api/v1/flight-quotes` (`ACTIVE|PRICE_CHANGED`, `expiresAt`),
`POST /api/v1/flight-quotes/:quoteId/accept`,
`POST /api/v1/orders` (+ `Idempotency-Key`),
`POST /api/v1/orders/:orderId/book` (+ `Idempotency-Key`, 202 `PENDING`),
`GET /api/v1/orders/:orderId` (poll tới `HELD`/`UNKNOWN`/`REJECTED`).

Adapter Airdata đứng **sau** các endpoint này, thay `FakeFlightProvider`
khi bật mode; FE không biết provider nào đang chạy.

| Nội bộ | Airdata | Ghi chú mapping |
|---|---|---|
| `POST /flight-searches` + poll kết quả | `POST /flights/search` (đồng bộ) hoặc operation `GET /flights/search/{searchId}` + `resources/{resourceId}` | Adapter chuẩn hoá `itineraries/trips/segments/fare` → `offers/farePackages`; lưu snapshot gốc (source, clientId, fareValue, segmentValue, fare breakdown) ở server gắn với offer/quote, không lộ nguyên trạng xuống FE |
| Giá `totalPriceVnd` (VND nguyên, BE tính) | `fare.totalAdult/Child/Infant`, `netFare/tax/discount/surcharge` (number) | BE cộng theo số khách + phí dịch vụ từ `SystemConfig`; làm tròn VND nguyên; không tin tổng do Airdata/FE tự cộng nếu lệch breakdown |
| `POST /flight-quotes` (`ACTIVE/PRICE_CHANGED`, `expiresAt`) | Không có endpoint quote; dùng snapshot search + `POST /flights/fare-rules` cho điều kiện vé | Hạn quote do ta đặt (ngắn, vd theo cấu hình) và ghi rõ là hạn nội bộ; giá chỉ chắc chắn khi book thành công với `priceHold` khớp |
| `POST /orders` (nháp, chưa gọi provider) | — | Giữ nguyên: tạo đơn nội bộ + `clientRef` nội bộ trước, chưa chạm Airdata |
| `POST /orders/:id/book` → worker | `POST /flights/book` | Worker dựng `FlightCreateBookingReq` từ snapshot quote + khách đã lưu; `paxType` ADT/CHD/INF → `ADULT/CHILD/INFANT`, title/giới tính theo enum Airdata; contact từ đơn |
| `GET /orders/:id` poll | `GET /flights/booking/{bookingCode}?source=` hoặc `POST /flights/booking/bookingCode` | Chỉ worker/reconcile gọi Airdata; FE chỉ đọc trạng thái nội bộ đã chuẩn hoá |
| `holdCode` / `holdUntil` | `bookingCode`/`pnr` / `timeHold` | Chỉ điền khi có bằng chứng từ response/retrieve; parse `timeHold` sau khi đối tác xác nhận định dạng + múi giờ |
| Hủy/xuất vé/thanh toán | Không có endpoint (mục 3.5) | Giữ feature flag tắt; không hứa với khách |

## 5. State dictionary (nội bộ ↔ Airdata)

Trạng thái đơn nội bộ hiện tại: `DRAFT | PENDING | HELD | UNKNOWN | REJECTED`
(`packages/contracts`). Airdata không khai báo enum `bookingStatus`
(chỉ là string) nên bảng dưới là **quy tắc dự kiến**, cần danh sách giá
trị thật từ đối tác trước khi code mapping cứng.

| Nội bộ | Điều kiện | Bằng chứng Airdata |
|---|---|---|
| `DRAFT` | Đơn nháp, chưa gửi book | — |
| `PENDING` | Worker đã nhận lệnh book, đang gọi/chờ | Chưa có response cuối |
| `HELD` | Book/retrieve xác nhận giữ chỗ còn hạn | Có `bookingCode`/`pnr` + `timeHold` trong tương lai + `bookingStatus` thuộc nhóm giữ chỗ (cần enum thật) |
| `UNKNOWN` | Timeout/mất phản hồi/5xx sau khi đã gửi book, hoặc response không parse được | Chưa có bằng chứng; **không** gửi lại book, **không** đoán mã; reconcile bằng retrieve nếu biết mã, nếu không biết mã thì chờ đối tác tra cứu (mục 7) |
| `REJECTED` | Airdata từ chối rõ ràng (hết chỗ, giá đổi không chấp nhận, validate khách…) | Response lỗi có mã/thông điệp phân biệt được — spec chưa khai báo, cần bảng lỗi thật |
| `EXPIRED` (đề xuất bổ sung khi tích hợp thật) | Hết `timeHold` mà chưa thanh toán/xuất vé | Retrieve cho thấy hết hạn/hủy; hiện contract chưa có trạng thái này, QA đã nhắc tới — cần OTA riêng nếu thêm |
| Đã xuất vé (chưa có) | Có số vé điện tử | `eticket[]/eTickets[]` có dữ liệu — chỉ hiển thị khi đối tác xác nhận quy trình issue |

Quy tắc an toàn giữ nguyên như fake: Idempotency-Key + ràng buộc DB ở
phía ta chống trùng lệnh book nội bộ; nhưng vì Airdata không nhận
idempotency key/clientRef của ta, một lần gửi book duy nhất cho mỗi đơn
và `UNKNOWN` là dừng — không retry mù.

## 6. Thiết kế provider adapter + feature flag

- `PROVIDER_MODE=fake` — **mặc định, bắt buộc cho demo #77** và mọi môi
  trường chưa được PM duyệt tích hợp. `FakeFlightProvider` như hiện tại.
- `PROVIDER_MODE=airdata-dev` — chỉ bật thủ công ở môi trường dev nội bộ
  sau khi: (1) key mới đã vào kho bảo mật, (2) PO/đối tác xác nhận quyền
  book/hold trên dev và dữ liệu test được phép, (3) có OTA triển khai
  riêng + QA. Giá trị lạ/thiếu key → **fail-fast khi khởi động** (không
  âm thầm rơi về fake ở môi trường tưởng là thật, và không bao giờ tự
  bật airdata).
- Biến môi trường (chỉ tên, không giá trị trong repo):
  - `AIRDATA_BASE_URL` — vd base dev ở mục 1; prod là URL khác do đối
    tác cấp, không suy đoán.
  - `AIRDATA_API_KEY` — từ secret store/env của server, gửi qua header
    `ad-api-key`; không vào `.env.example` dạng giá trị thật (chỉ dòng
    trống/comment), không log (che cả header khi log request), không
    vào `SystemConfig`.
  - Tuỳ chọn vận hành: `AIRDATA_TIMEOUT_MS`, `AIRDATA_SEARCH_SOURCES`
    (giới hạn nguồn `QH/VJ/…` được phép) nếu cần.
- Feature flag: giữ `featureFlags.payment=false`, `ticketing=false`
  cho tới khi có API/quy trình tương ứng; `hold` chỉ true với fake
  hoặc airdata-dev đã duyệt. FE không tự bật theo provider.
- Adapter là module BE riêng sau interface provider hiện có
  (search/quote/book/retrieve), gồm: HTTP client có timeout + giới hạn
  retry chỉ cho GET/search an toàn (không retry book), chuẩn hoá lỗi
  về `REJECTED` vs `UNKNOWN`, lưu snapshot search/quote và response
  book đã lọc dữ liệu nhạy cảm để đối chiếu, log che contact/PNR/key.
- Lượt này **không sửa `apps/*`**, không thêm env vào compose/demo:
  tránh mọi rủi ro cho demo 9h 2026-12-11.

## 7. Điểm chưa rõ — câu hỏi chặn cho PO/đối tác

Chặn trước khi gọi có auth / code adapter:

1. Key dev: cấp mới qua kho bảo mật (key đã dán trong chat coi như lộ —
   đề nghị revoke/rotate phía Airdata), gắn agency nào, quyền tới đâu
   (search-only hay book được), quota/rate-limit, IP allowlist, hạn key?
2. Book trên dev có tạo hold/PNR thật ở hãng/GDS không, có trừ tiền/
   công nợ agency không? Dữ liệu khách test nào được phép dùng?
3. `POST /flights/book` là hold hay xuất vé ngay? `timeHold` nghĩa là
   gì (deadline tuyệt đối/độ dài, định dạng, múi giờ), hết hạn xử lý
   sao, gia hạn được không?
4. Response thật của book/retrieve (spec để `object`): xin mẫu response
   đã lọc dữ liệu + danh sách giá trị `bookingStatus`/`statusCode` và
   bảng mã lỗi HTTP/body cho hết chỗ, đổi giá, sai khách, quá quota.
5. Chống trùng/reconcile: có nhận client reference/idempotency key của
   đối tác tích hợp không? Nếu book timeout không biết `bookingCode`,
   tra cứu bằng gì (contact + chuyến + thời gian?) và SLA tra cứu?
6. Issue/cancel/refund/change: API ở đâu (spec retail này không có)?
   Nếu qua quy trình agency thủ công thì SLA và điều kiện hủy hold?
7. Quote: `clientId`/`fareValue`/`segmentValue` sống bao lâu, book có
   re-price không, giá lệch thì response thế nào (`priceHold`)?
   `type` trong `FlightCreateBookingReq` nhận giá trị gì?
8. Search: khi nào dùng POST đồng bộ vs operation polling
   (`searchId/resources`)? `departDate` định dạng nào, `sources` nào
   được phép cho agency của ta, giới hạn số khách/chặng?
9. Thanh toán: `paymentType OFFICE/HOME/QR` + `Order`/`topup` có bắt
   buộc trong luồng của ta không, hay ta tự thu tiền rồi agency xuất vé?
10. Môi trường prod: base URL, quy trình cấp key prod, hợp đồng/SLA,
    hỗ trợ sự cố `UNKNOWN` ngoài giờ.

## 8. Bằng chứng runtime search dev (OTA-016, ca đêm 2026-12-10)

> Gọi thật Airdata **dev** qua kho bảo mật, chỉ search/metadata/fare-rules.
> Không book/issue/cancel/retrieve. Mẫu đã làm sạch:
> `docs/airdata-search-sample.json` (redact `fareValue`, `bookingClassId`,
> `combinationKeys`, searchId/resource id; không PII).
> Demo freeze `main 4066c40` không bị chạm; phần này ở branch riêng.

### 8.1 Luồng thật khác spec

| Bước | Spec | Runtime 2026-12-10 |
|---|---|---|
| `POST /flights/search` thiếu `sources` | `sources` tuỳ chọn | **500** `TypeError: Cannot read properties of undefined (reading 'filter')` → thực tế `sources` **bắt buộc** |
| `POST /flights/search` có `sources=[QH,VJ,VU,VN1A,9G]`, HAN→SGN 2026-12-20, 1 ADT, VND | `200 FlightSearchRes{itineraries[].trips[]}` | **200 `{data:"<searchId uuid>"}`** — bất đồng bộ kiểu operation, không trả chuyến ngay |
| Poll | `GET /flights/search/{searchId}` | `status: InProgress→Succeeded`, `completedJobs/numberOfJobs=5/5`, `pollingInterval=1`, `resources[]` (5 id), kèm `paramsStr` (base64 request — không log/lưu nguyên) |
| Kết quả | `GET .../resources/{resourceId}` → `FlightSearchV2ItineraryRes` | `{searchId,itineraryId:1,source,isGroupedItineraryResponse:false,trips[],id}` — **một resource / một source**; source rỗng (QH) thêm `departure/departureDate/arrival`, `trips:[]` |
| Metadata | `GET /metadata/airports-iata/codes` | Thiếu query → 400 (`airportCodes must be a string`); `?airportCodes=HAN,SGN` → 200. `GET /metadata/available-distributor` → 200, danh sách rộng hơn enum spec (thêm QP/5J/8M/EK/C1/6E/STO/TK/PR/MH/CHARTER) |
| Fare-rules | `POST /flights/fare-rules {source,fareValue}` | VN1A: 400 `Invalid request params` (cả fareValue đầy đủ lẫn phần đầu); VU: `fareValue=""` nên 400 validate; 9G/VJ: **500 `Method not implemented.`** → chưa dùng được, điều kiện vé phải lấy từ penalties trong search (8.3) |

Kết quả mẫu: **52 trips / 305 fareOptions** — VN1A(VN) 23 trips/197 gói,
9G 20/81, VJ 6/18, VU 3/9, QH 0. Trực tiếp 38, nối chuyến 14
(stop DAD 10, PQC 4 — toàn bộ VJ trong mẫu là nối chuyến).
`totalAdult` 743.240–9.746.181 VND. Không trùng (airline, flightNumber, giờ bay)
giữa các source trong mẫu này.

### 8.2 Mapping runtime → contract nội bộ (`packages/contracts`)

Một `trips[]` = một `FlightOffer`; một `fareOptions[]` = một `FarePackage`
(khác spec cũ: fare nằm ở trip, không nằm trong segment).

| Contract | Airdata runtime | Ghi chú |
|---|---|---|
| `offerId` | Tự sinh phía BE; snapshot giữ `source+flightId+itineraryId+clientId+segments[].segmentValue/bookingClassId+fareOptions[].fareValue` | `clientId` **không duy nhất**: VN1A=`VNA`, 9G=`SPA`, VJ/VU=`""` — không dùng làm khóa. `fareValue`/`bookingClassId` dạng token ký — chỉ lưu server, redact khỏi log/fixture/FE |
| `airlineCode` / `flightNumber` | `trip.airline` / `trip.flightNumber` | Nối chuyến flightNumber dạng `"505 \| 639"`; cần tách theo `segments[]`. `operator` = airline trong mẫu |
| `airlineName` | **Thiếu** | Tự map từ mã hãng phía ta (VN/VJ/VU/9G/QH) |
| `origin/destination` | `trip.departure.IATACode` / `arrival.IATACode` | Kèm `city/name/terminal/timezone:"+07:00"`; VU/VJ city/name rỗng/thiếu nhất quán |
| `departureAt/arrivalAt` | `departure.at` / `arrival.at` (ISO UTC, vd `2026-12-19T22:00:00.000Z` = 05:00 +07 ngày 20) | FE hiển thị theo +07; `departDate` gửi `2026-12-20T00:00:00.000Z` được hiểu là ngày 20 giờ VN |
| `durationMinutes` / `stops` | `trip.duration` / `trip.legs-1` (+`stopPoint`) | Duration nối chuyến gồm chờ (VJ 275'); segment có duration riêng |
| Segment (contract hiện chưa có mảng segment) | `segments[]`: `leg,airline,operating,flightNumber,departure/arrival,duration,groupClass,bookingClass,fareBasisCode?,airCraft,cabin,meal,marriageGrp,segmentId,segmentValue` | Offer hiện tại chỉ 1 flightNumber/origin/destination → nối chuyến cần mở rộng contract (OTA riêng) hoặc tạm lọc `legs=1` |
| `farePackages[].packageId` | Tự sinh; khóa thật là snapshot `fareValue` (+`combinationKeys` ở 9G) | VU `fareValue=""` — không có khóa gói từ provider, rủi ro khi book |
| `name` | `fareType` (Economy Lite/Classic/Flex, Eco, Deluxe, SkyBoss, Premium…) | 9G `fareType=""`, phải fallback `groupClass`/`fareBrand`; cùng chuyến VN có 2 gói cùng tên Economy Lite khác fareBasis/giá |
| `bookingClass` | `fareOptions[].bookingClass` | Trip-level `bookingClass/groupClass` là chuỗi gộp `"T \| L \| M…"` — không dùng trực tiếp |
| `totalPriceVnd` | BE tính: `totalAdult×ADT+totalChild×CHD+totalInfant×INF` + phí dịch vụ SystemConfig | Kiểm chứng: `fare+tax+surcharge-discount=total` đúng 305/305 gói (ADT). Mẫu 1 ADT nên child/infant=0 — chưa kiểm chứng giá CHD/INF |
| `priceBreakdown[]` | `fare*/tax*/discount*/surcharge*/total*` theo loại khách | Contract hiện chỉ có unit/total theo loại khách; muốn tách thuế/phí cần mở rộng |
| `serviceFeeVnd` | **Thiếu** (Airdata không trả phí của ta) | Lấy từ SystemConfig như fake |
| `baggageKg` / `cabinBaggageKg` | `baggageAllowances[]` (`CHECKED_BAGGAGE`/`CARRY_ON`, `measurement.value` KG, `quantity`, `freeText`) | Đủ 305/305 gói. Nhưng `bagWeight` text không nhất quán (`"0"` ở 9G dù allowance 23kg; `""` ở VU/VJ) → chỉ tin `baggageAllowances`. VJ Eco: checked quantity 0/measurement null = 0kg. Số kiện (`1 PCs x 23kg`) contract chưa diễn đạt được |
| `conditions.refundable/changeable` | Suy từ `noRefund` + `cancelPenalties[]/changePenalties[]` (`amount,nonRefundable,applies,applicableTimeEnd`) | Có ở 305/305. `noRefund=true` nhưng penalty `nonRefundable=false`+phí (VJ) — mâu thuẫn, cần quy tắc ưu tiên + hỏi đối tác. `description` tự soạn từ penalty |
| (chưa có trong contract) `seatAvailable`, `expiredAt` | `seatAvailable` (9 = cap phổ biến, có gói 1–3 ghế; VJ 50–162), `expiredAt` chỉ VJ (epoch ms) | Nên thêm cảnh báo sắp hết ghế + hạn quote thật khi có; nguồn khác không có `expiredAt` → hạn quote vẫn tự đặt |
| Quote/hold | Vẫn không có quote endpoint; fare-rules chưa chạy (8.1) | Giữ thiết kế mục 4–5: snapshot search + kiểm chứng giá khi book |

### 8.3 Khác biệt với FakeFlightProvider

- Fake: đồng bộ, deterministic, mỗi offer đúng 2 gói (Eco Light 0kg / Eco Plus
  20kg), xách tay luôn 7kg, `conditions` boolean rõ, giá tròn, chỉ bay thẳng.
  Airdata: bất đồng bộ 5 job theo source, 3–12 gói/chuyến, hạng từ Economy
  tới Business, hành lý 0–32kg + xách tay 7–14kg, điều kiện dạng penalty tiền,
  có nối chuyến, ghế còn lại và giá lẻ tới đồng (thuế phí thật).
- Fake tự quyết `packageId/offerId`; Airdata khóa gói là token
  (`fareValue`) phải giữ ở server — FE không được thấy/gửi lại giá.
- Fake có kịch bản price-change/lost-response; Airdata chưa kiểm chứng
  book nên chưa biết giá có đổi giữa search→book hay không.

### 8.4 Trường thiếu/mơ hồ — cần đối tác xác nhận

1. `sources` bắt buộc thực tế nhưng spec để tuỳ chọn; danh sách source được
   phép cho key này (available-distributor rộng hơn enum search)?
2. Fare-rules: khi nào implement cho 9G/VJ, VN1A cần `fareValue` dạng nào?
3. `clientId` rỗng (VJ/VU) và `fareValue` rỗng (VU): book bằng khóa nào?
4. `noRefund` vs `cancelPenalties.nonRefundable` mâu thuẫn — trường nào thắng?
5. `seatAvailable=9` là cap "9+" hay số thật? `expiredAt` chỉ VJ — hạn sống
   của `fareValue`/kết quả search các nguồn khác?
6. Giá CHD/INF, khứ hồi RT, `isGroupedItineraryResponse=true`: chưa gọi thử
   trong lượt này (chỉ OW 1 ADT) — cần lượt search bổ sung trước khi code adapter.

## 9. Việc tiếp theo đề xuất (sau demo #77)

1. PM/PO: lấy key mới qua kho bảo mật + trả lời mục 7 (ít nhất 1–5).
2. OTA triển khai adapter `airdata-dev` sau interface provider, mặc
   định tắt; test bằng fixture từ mẫu response thật đã lọc dữ liệu.
3. QA sandbox: search HAN→SGN có auth, book/hold dev bằng dữ liệu test
   được phép, retrieve/reconcile, kịch bản timeout → `UNKNOWN`.
4. Chỉ cân nhắc prod khi có hợp đồng, API issue/cancel hoặc quy trình
   vận hành tương đương, và quyết định thanh toán/xuất hóa đơn (S3–S4).

## 10. Provider `airdata-dev` đã triển khai (#162, 2026-12-15)

PO yêu cầu bản build trên server kết nối trực tiếp Airdata **dev**
thay FakeFlightProvider. Đã triển khai sau đúng contract nội bộ
`/api/v1` hiện có — FE không biết provider nào đang chạy:

- `PROVIDER_MODE=airdata-dev` (api + worker). Mode lạ khác vẫn
  fail-fast; `fake` giữ nguyên (kể cả production guard + demo
  opt-in). Production + `airdata-dev` **được phép** khi có key —
  server chạy `NODE_ENV=production` qua compose nhưng vẫn gọi
  Airdata dev — với điều kiện `AIRDATA_BASE_URL` là https trên host
  `api-dev.*` (mặc định `https://api-dev.airdata.site/retail/api`);
  host khác/production bị từ chối khởi động.
- Env: `AIRDATA_API_KEY` bắt buộc (thiếu → fail-fast, không log
  key), `AIRDATA_BASE_URL`, `AIRDATA_ORIGIN`/`AIRDATA_REFERER`
  (header book; mặc định `https://api-dev.airdata.site`),
  `AIRDATA_TIMEOUT_MS` tuỳ chọn. Đặt trong `.env` trên server,
  không commit. Compose đã truyền các biến này cho api+worker.
- Search (api, `apps/api/src/airdata.ts`): `POST /flights/search`
  (sources `[QH,VJ,VU,VN1A,9G]` bắt buộc thực tế) → poll
  `GET /flights/search/{searchId}` → `GET .../resources/{id}`.
  Map trips/fareOptions qua `normalize.ts` (một chiều + khứ hồi:
  chiều về ghép cùng source, rẻ nhất; gói giá ghép cùng
  bookingClass nếu có). Giá BE tính: tổng fare từng chiều + phí
  dịch vụ một lần. `fareValue`/`clientId`/`segmentValue` chỉ nằm
  trong `provider_snapshot` phía server (search → quote → order),
  không trả FE, không log.
- Book (worker, `apps/worker/src/airdata.ts` + seam trong
  `hold.ts`): `POST /flights/book` (`type: BOOKING`, itinerary từ
  snapshot server, `paxssr: []`/`paxSeat: []`, header
  Origin/Referer + `Accept`/`User-Agent` thật + `ad-api-key`).
  Kết quả draft chờ thanh toán map trung thực sang trạng thái nội
  bộ mới **`AWAITING_PAYMENT`**: `providerBookingCode` = mã draft,
  `pnr`/`holdCode`/`holdUntil`/`payBy` đều null, thanh toán qua
  luồng của ta bị khóa. Lỗi 4xx rõ ràng → `REJECTED`; mất phản
  hồi/5xx/không parse được → `UNKNOWN`, không gửi lại Book
  (idempotency/UNKNOWN hiện có giữ nguyên; Airdata không nhận
  clientRef của ta nên UNKNOWN không có mã draft sẽ đối soát
  inconclusive → escalate hỗ trợ như OTA-032).
- Retrieve (worker): `GET /flights/booking/{bookingCode}?source=BOOKING`,
  đối chiếu số khách/chuyến bay/tổng tiền (tổng provider + phí
  dịch vụ so với tổng đơn; lệch → price-mismatch dừng thanh toán
  như OTA-044), cập nhật `retrieveComparison` như hiện có.
- Khóa thanh toán/xuất vé thật **vẫn tắt** (`featureFlags.payment/
  ticketing=false`, guard HELD-only): không thu tiền thật, không
  xuất vé thật, không gọi production. Luồng sau thanh toán vẫn chờ
  đối tác (#3/#98).

Giới hạn đã biết của bản này:

- Checkout chưa thu thập title/giới tính khách; book mặc định
  title theo loại khách (`MR`/`MSTR`/`MISS`) và contact `MR`.
  Cần bổ sung form nếu đối tác yêu cầu đúng title.
- Payload book dựng theo spec `BookingReqItinerary` + phát hiện
  runtime 2026-12-14; chưa kiểm chứng live bằng key trên server
  trong lượt code này (test bằng fixture làm sạch + mock fetch).
  PM/PO kiểm chứng live trên server sau khi đặt key vào `.env`:
  search HAN→SGN, book draft, retrieve đối chiếu, gửi lại book
  không trùng.
- Retrieve/lookup Airdata chạy trong transaction của worker
  (giữ row lock tối đa `AIRDATA_TIMEOUT_MS`, mặc định 30s) — chấp
  nhận ở v1; tách hai pha như dispatch nếu cần.
- Giá CHD/INF thiếu trong fareOption sẽ fallback (CHD = giá ADT,
  INF = 10% ADT) thay vì 0; cần kiểm chứng khi search có trẻ em.
