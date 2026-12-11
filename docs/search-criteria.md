# Tiêu chí tìm kiếm (OTA-021)

Form tìm kiếm gửi `POST /api/v1/flight-searches` với:

| Trường | Kiểu | Mặc định | Ghi chú |
| --- | --- | --- | --- |
| `origin` / `destination` | mã sân bay IATA | HAN / SGN | phải khác nhau |
| `departureDate` | `YYYY-MM-DD` | +7 ngày | không ở quá khứ |
| `passengers` | `{ adults, children, infants }` | 1 / 0 / 0 | tổng tối đa 9, em bé ≤ người lớn |
| `cabinClass` | `ECONOMY \| PREMIUM_ECONOMY \| BUSINESS \| FIRST` | `ECONOMY` | khoang sai → 400 `VALIDATION_ERROR` |
| `directOnly` | boolean | `false` | `true` → chỉ chuyến `stops === 0` |
| `scenario` | kịch bản demo | `success` | xem `docs/demo-script.md` |

## Chặn ở FE trước khi gửi

`apps/web/src/logic.ts` — `validateSearchCriteria(criteria, today)` trả về
thông báo lỗi tiếng Việt hoặc `null`. `App.tsx` dùng chung hàm này nên quy
tắc ở FE và BE giống nhau: trùng tuyến, ngày rỗng/sai định dạng/quá khứ,
tổng khách 0 hoặc > 9, em bé nhiều hơn người lớn đều bị chặn ngay trên form,
không gửi request. Bộ đếm hành khách trên form đã giới hạn sẵn (tối đa 9,
em bé ≤ người lớn); validation là lớp chặn thứ hai cho dữ liệu bất thường.

## Lọc ở BE trước khi cache

`apps/api/src/domain.ts` — `filterOffersByCriteria(offers, { cabinClass?, directOnly? })`
là hàm thuần, dùng chung cho handler và test. `POST /flight-searches` lọc
offers **trước** `store.createSearch`, nên báo giá tạo từ search đó không bao
giờ thoát khỏi khoang / bay-thẳng mà khách đã chọn. Không đổi schema DB
(`SearchRecord` không cần thêm cột — offers đã lọc được lưu sẵn).

## Sửa tiêu chí qua Back

Nút "Sửa tìm kiếm" ở màn kết quả chỉ đổi màn hình (`setScreen("search")`);
toàn bộ tiêu chí (tuyến, ngày, khách, khoang, bay thẳng, kịch bản) nằm ở state
cấp App nên được giữ nguyên. Thanh tóm tắt ở màn kết quả hiển thị lại tiêu chí
đã chọn (hạng ghế + "chỉ bay thẳng" khi bật) để khách kiểm tra trước khi sửa.

## Giới hạn dữ liệu giả (demo S0)

`FakeFlightProvider` hiện chỉ sinh chuyến **hạng Phổ thông, bay thẳng**
(`domain.ts`: `tripType`/`direction`/`cabinClass` cố định). Hệ quả đúng đắn,
không phải lỗi:

- Chọn khoang Thương gia / Hạng nhất / Phổ thông đặc biệt → kết quả 0 chuyến;
  màn kết quả ghi rõ "không có chuyến nào khớp tiêu chí đã chọn (hạng …)".
- Bật "chỉ bay thẳng" trên dữ liệu giả không loại chuyến nào (tất cả đều thẳng).
- Form ghi chú "Bản demo dữ liệu giả hiện chỉ có hạng Phổ thông" ngay dưới ô
  chọn khoang để người demo không nhầm.

Khi có provider thật (Airdata, OTA-016) trả nhiều khoang/chuyến nối, hai tiêu
chí này lọc đúng mà không cần sửa FE — API đã nhận và kiểm tra chúng.
