# Chuẩn hóa hành trình và gói giá — OTA-017 (#18)

> BE, S1. Dependency: OTA-016 (Airdata dev search — đã đạt, merge `60d6100`).

## Vấn đề

Contract S0 phẳng: một offer chỉ có một `flightNumber` / `origin` /
`destination`, không diễn đạt được chặng nối chuyến, chiều đi/về, hạng
khoang, nhóm giá. `offerId`/`packageId` suy từ vị trí template nên đổi
thứ tự template là đổi id. Tài liệu OTA-016 (`docs/airdata-adapter.md`
§8.2) đã ghi: nối chuyến cần mở rộng contract, `fareType` cùng chuyến
có thể trùng tên khác giá, số kiện hành lý chưa diễn đạt được.

## Mô hình chuẩn hóa (`packages/contracts`, `apps/api/src/normalize.ts`)

| Trường mới | Ý nghĩa |
|---|---|
| `FlightOffer.segments: FlightSegment[]` | Các chặng theo thứ tự bay. Bay thẳng = 1 segment; nối chuyến = 1 segment/chặng. `stops = segments.length - 1`. |
| `FlightOffer.tripType` | `OW` / `RT` / `MC` (khớp `type` của Airdata search). |
| `FlightOffer.direction` | `outbound` / `return` — chiều của hành trình này. |
| `FlightOffer.cabinClass` | `ECONOMY` / `PREMIUM_ECONOMY` / `BUSINESS` / `FIRST` (khớp `cabinPreference.cabin` của Airdata). |
| `FlightOffer.offerKey` | sha256 của nội dung chuẩn hóa (tripType + direction + cabinClass + từng segment: hãng, số hiệu, đi/đến, giờ đi/đến). |
| `FarePackage.fareGroup` | Mã nhóm giá chuẩn, vd `ECO_SAVER`, `ECO_FLEX`, `ECO_LIGHT`, `ECO_PLUS`. Khác bookingClass: hai gói có thể cùng hạng đặt chỗ nhưng khác nhóm giá. |
| `FarePackage.packageKey` | sha256(offerKey + fareGroup + bookingClass + baggageKg + cabinBaggageKg + số kiện). Giá **không** nằm trong key: đổi giá không đổi định danh gói (luồng `PRICE_CHANGED`). |
| `FarePackage.checkedPieces` / `cabinPieces` | Số kiện hành lý, vd "1 PCs x 23kg" (Airdata `baggageAllowances[].quantity`). |

## Quy tắc kiểm chứng (`normalizeOffer`)

- Ít nhất 1 segment; legs đánh lại 1..n theo thứ tự bay.
- Chặng liên tục: `segments[i].destination === segments[i+1].origin`,
  chặng sau không cất cánh trước khi chặng trước hạ cánh.
- Offer origin/destination/departure/arrival khớp segment đầu/cuối.
- `durationMinutes` khớp khoảng departure→arrival trong 1 phút (đã gồm
  thời gian nối chuyến); tổng thời lượng các chặng không vượt tổng.
- `assertNoDuplicateOfferKeys` / `assertNoDuplicatePackageKeys`: trùng
  `offerKey` (cùng hành trình chuẩn hóa liệt kê 2 lần, vd 2 source
  Airdata trùng nhau) hoặc trùng `packageKey` đều throw
  `NormalizationError` thay vì âm thầm ghi đè.

## Định danh (TC-06 / TC-07)

- **TC-06:** VN210 06:00 và VN210 13:30 cùng số hiệu khác giờ →
  `offerKey`/`offerId` khác nhau. `offerId` suy từ nội dung
  (`offer-HAN-SGN-<ngày>-VN210-0600`), không còn chỉ số vị trí template.
- **TC-07:** VJ120 Eco Light / Eco Plus cùng bookingClass `E`, khác
  fareGroup (`ECO_LIGHT`/`ECO_PLUS`) và hành lý (0kg/20kg) →
  `packageKey`/`packageId` khác nhau.
- Tính xác định: cùng input → cùng key (test đối chiếu 2 lần build).

## Mapping Airdata → contract (bổ sung §8.2 của adapter doc)

| Contract | Airdata runtime |
|---|---|
| `segments[]` | `trips[].segments[]`: `leg, airline, flightNumber, departure/arrival, duration`. Số hiệu nối chuyến dạng `"505 \| 639"` ở trip-level phải tách theo `segments[]`, không dùng trực tiếp. |
| `tripType` / `direction` | `type` OW/RT/MC của search; offer chiều về có `direction: "return"`. |
| `cabinClass` | `segments[].cabin` hoặc `cabinPreference.cabin`. |
| `fareGroup` | `fareOptions[].fareType` qua `fareGroupCode()` (`"Economy Lite"` → `ECO_LITE`); fallback `groupClass`/`fareBrand` khi `fareType` rỗng (9G); giá trị lạ → dạng UPPER_SNAKE, không gộp chung. |
| `checkedPieces` / `cabinPieces` | `baggageAllowances[]` (`CHECKED_BAGGAGE`/`CARRY_ON`, `quantity`). Chỉ tin `baggageAllowances`, không tin `bagWeight` text (không nhất quán giữa các source). |
| `offerKey` / `packageKey` | Tự sinh phía BE. Khóa thật của provider (`clientId`, `fareValue`, `segmentValue`, `combinationKeys`) vẫn chỉ lưu snapshot ở server, không lộ xuống FE, không dùng làm key nội bộ (`clientId` không duy nhất, `fareValue` VU rỗng). |

## Ngoài phạm vi

- Không đổi endpoint, luồng quote/order/book, DB schema, hay FE
  (FE bỏ qua field JSON mới; hiển thị segments/cabin/fareGroup là việc
  FE riêng, issue sau).
- Không parse `fareValue`/penalties thành điều kiện hoàn/đổi chi tiết —
  vẫn dùng `noRefund` + penalties như OTA-016; câu hỏi mâu thuẫn
  `noRefund` vs penalty chờ đối tác (adapter doc §8.4).
- `seatAvailable` / `expiredAt` chưa đưa vào contract (chỉ VJ có
  `expiredAt`); hạn quote vẫn do ta đặt nội bộ.

## Test

`apps/api/test/normalize.test.ts` (TC-06/TC-07, nối chuyến 2 chặng,
từ chối chặng không liên tục/giờ sai, mapping `fareGroupCode`,
trùng key) + assert bổ sung trong `apps/api/test/app.test.ts`.
