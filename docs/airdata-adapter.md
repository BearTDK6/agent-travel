# Airdata adapter — nghiên cứu tích hợp (OTA-002 / OTA-016)

> Trạng thái: **nghiên cứu spec, chưa tích hợp, chưa gọi API có auth.**
> Demo mốc #77 (9h 2026-12-11) vẫn chạy `PROVIDER_MODE=fake` mặc định;
> tài liệu này không thay đổi hành vi demo và không sửa `apps/*`.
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

## 8. Việc tiếp theo đề xuất (sau demo #77)

1. PM/PO: lấy key mới qua kho bảo mật + trả lời mục 7 (ít nhất 1–5).
2. OTA triển khai adapter `airdata-dev` sau interface provider, mặc
   định tắt; test bằng fixture từ mẫu response thật đã lọc dữ liệu.
3. QA sandbox: search HAN→SGN có auth, book/hold dev bằng dữ liệu test
   được phép, retrieve/reconcile, kịch bản timeout → `UNKNOWN`.
4. Chỉ cân nhắc prod khi có hợp đồng, API issue/cancel hoặc quy trình
   vận hành tương đương, và quyết định thanh toán/xuất hóa đơn (S3–S4).
