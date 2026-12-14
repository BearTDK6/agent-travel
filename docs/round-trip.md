# Khứ hồi (round-trip) fake/mock — OTA-RT-01 (#160)

Trạng thái: **fake/mock only**. Luồng khứ hồi chạy trọn trên
FakeFlightProvider để mở bán phía sản phẩm (tìm → báo giá → đơn →
giữ chỗ → retrieve đối chiếu), nhưng **chưa** nối BGT/Airdata thật,
không thu tiền/xuất vé thật. Phần thật còn chờ đối tác và giữ mở:
**#98** (UAT khứ hồi thật qua Retrieve) và **#3** (sandbox/quyền
BGT, phạm vi khóa Airdata cho book/issue thật).

## Tìm chuyến

`POST /api/v1/flight-searches` nhận thêm `tripType?: "OW"|"RT"` và
`returnDate?: string` (YYYY-MM-DD):

- Bỏ trống cả hai → `OW`; có `returnDate` mà không có `tripType` → `RT`.
- `OW` kèm `returnDate` → 400; `RT` thiếu `returnDate` → 400;
  `tripType` khác `OW`/`RT` (kể cả `"MC"`) → 400.
- `returnDate` sai định dạng / ở quá khứ / trước `departureDate` →
  400. `returnDate == departureDate` (về cùng ngày) hợp lệ.

Response tìm chuyến thêm `tripType: "OW"|"RT"` và
`returnDate: string|null`, lưu vào `flight_searches`
(`trip_type`, `return_date`); tìm cũ/legacy đọc ra `OW`/`null`.

## Offer và giá

- `FlightOffer.tripType` là `OW`/`RT`; `legs: OfferLeg[]` luôn có —
  OW 1 leg `outbound`, RT 2 leg `outbound` + `return`. Trường cấp
  offer (hãng, số hiệu, giờ, `segments`) là leg outbound để tương
  thích ngược. `offerKey` của RT gồm cả hai leg + `returnDate`;
  `offerId` RT chứa ngày về nên không trùng offer OW.
- FakeFlightProvider ghép chiều về theo **cùng template** với chiều
  đi (cùng hãng/số hiệu/giờ khởi hành/thời lượng/giá gốc), bay
  `destination → origin` vào `returnDate`. Xác định (deterministic)
  và tiền hai chiều bằng nhau nên breakdown gộp khớp tuyệt đối.
- `FarePackage.directionPrices[]`: tiền vé **thuần** từng chiều
  (= tổng `priceBreakdown` của chiều). Tổng gói =
  `sum(directionPrices.totalPriceVnd) + serviceFeeVnd`.
  **Phí dịch vụ tính một lần** cho mỗi khách ADT/CHD trên cả đơn
  (50.000đ hiện hành), không nhân đôi theo chiều.
  `priceBreakdown` cấp gói là gộp theo loại khách cả hai chiều.
  OW có đúng 1 phần tử `outbound` và tổng như trước.
- Báo giá `price-change`: scale tiền vé cả hai chiều (+8%), phí giữ
  nguyên, bất biến `total = sum(directionPrices) + fee` vẫn đúng.

## Đơn và giữ chỗ (worker)

- Tạo đơn khởi tạo legs theo offer: RT 2 leg `PENDING` kèm tiền
  thuần + giờ khởi hành từng chiều; OW 1 leg như cũ. Lưu ở
  `order_pnrs` (thêm cột `hold_code`, `total_price_vnd`,
  `hold_until`, `pay_by`).
- Worker đọc `offer.tripType` + `offer.legs` +
  `selectedPackage.directionPrices` từ `orders.offer` JSON:
  - RT `success`: 2 leg `HELD`, PNR riêng từng chiều
    (`pnrFor(clientRef + ":outbound" | ":return")`), `holdCode`
    riêng từng chiều tương tự; `order.pnr`/`hold_code` là outbound.
  - RT `lost-response`: cả hai leg `UNKNOWN`; đối soát/retrieve sau
    đó ra cả hai `HELD` đúng PNR/holdCode/tiền từng chiều.
  - RT `rejected`/`sold-out`: cả hai leg `REJECTED`.
  - `partial-return-failed`: outbound `HELD`, return `REJECTED` →
    `PARTIAL`. Scenario mới **`partial-return-unknown`**: outbound
    `HELD`, return `UNKNOWN` → `PARTIAL`. Cả hai đều
    `paymentBlocked = true`, `payBy = null` (leg HELD giữ
    `holdUntil`, `payBy` null); retrieve ra PARTIAL cũng khóa
    thanh toán như vậy.
  - `price-change` RT: `bookedTotalPriceVnd` scale phần vé từng
    chiều, phí nguyên.
- `OrderLeg` thêm `holdCode`, `totalPriceVnd` (tiền thuần chiều),
  `holdUntil`, `payBy`: leg `HELD` mang hạn của đơn; leg
  `REJECTED`/`UNKNOWN` để `holdCode`/`pnr`/`holdUntil`/`payBy`
  null (tiền chiều vẫn ghi nếu biết). `departure_at` của mỗi leg là
  giờ của chính chiều đó (chiều về không còn mượn giờ chiều đi).
- Chống trùng Book/Idempotency-Key giữ nguyên: book RT hai lần cùng
  key không tạo hold thứ hai.

## Đối chiếu sau retrieve

`Order.retrieveComparison` là `null` khi `lastRetrievedAt` null.
Khi đã retrieve, API dựng bản đối chiếu từ dữ liệu đã lưu
(order/legs/offer/passengers): mã đơn, trạng thái, `checkedAt`
(= `lastRetrievedAt`), `retrieveVersion`, tổng tiền/phí/tổng hãng
xác nhận, từng leg (trạng thái, PNR, holdCode, tiền thuần, giờ bay,
các chặng) và từng khách kèm các chiều bay. `matched = true` chỉ
khi mọi leg `HELD` và `bookedTotalPriceVnd === totalPriceVnd`.

Đây là đối chiếu **fake phía sản phẩm** sau retrieve — không phải
đọc trực tiếp từ hãng. UAT khứ hồi thật qua Retrieve vẫn chờ ở
**#98**; quyền book/issue thật vẫn chờ ở **#3**. Chỉ khi hai mục đó
xong mới được coi là sẵn sàng bán thật.
