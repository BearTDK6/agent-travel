# Hiển thị kết quả và bộ lọc (OTA-022)

Màn kết quả (`apps/web/src/App.tsx` → `ResultsScreen`) làm việc trên kết quả
tìm kiếm đã tải về, không gọi lại nguồn vé khi lọc/sắp xếp.

## Những gì màn kết quả hiển thị

- **Giá cả nhóm:** mỗi gói cước hiển thị tổng tiền cho toàn bộ hành khách
  (`totalPriceVnd`, do BE tính) kèm chi tiết theo loại khách
  (`priceBreakdown`: Người lớn/Trẻ em/Em bé × số lượng) và phí dịch vụ tách
  riêng khi cấu hình `serviceFeeDisplay === "separate"`. Thanh tóm tắt nhắc
  "giá là tổng cho N khách".
- **Giờ đến hôm sau:** giờ đến kèm `+N ngày` khi lệch ngày lịch
  (`dayOffset` trong `format.ts`) và dòng "Ngày đến: …" ghi rõ ngày đến,
  tránh nhầm với chuyến đến cùng ngày.
- **Sắp xếp:** giá thấp nhất (theo gói rẻ nhất của chuyến), giờ bay sớm nhất,
  thời lượng ngắn nhất — `filterAndSortOffers` trong `logic.ts`.
- **Bộ lọc:** hãng bay + khung giờ bay (sáng sớm / buổi sáng / buổi chiều /
  buổi tối). Tiêu chí tìm kiếm gốc (hạng ghế, chỉ bay thẳng) do API áp dụng
  lúc tìm, không phải bộ lọc ở màn này.

## Lọc không gọi lại nguồn (TC-04)

`filterAndSortOffers(offers, { airlines, buckets, sort })` là hàm thuần:
nhận mảng offer đã tải, trả mảng mới đã lọc/sắp xếp, không gọi mạng, không
đổi mảng gốc. Màn kết quả giữ `SearchResult` trong state và chỉ chạy lại hàm
này khi người dùng đổi lọc/sắp xếp — không có request `POST /flight-searches`
hay `GET /flight-searches/:id` nào phát sinh. Muốn đổi tiêu chí tìm kiếm
(tuyến, ngày, hạng ghế, số khách) phải bấm "Sửa tìm kiếm" và tìm lại.

## Ba trạng thái rỗng — phân biệt rõ (TC-05)

`resultsEmptyState(totalOffers, filteredCount)` trong `logic.ts`:

| Trạng thái | Khi nào | Màn hình hiển thị | Cách khắc phục |
|---|---|---|---|
| `no-offers` | Nguồn trả 0 chuyến cho tuyến/ngày này | "Không có chuyến nào cho tuyến … vào ngày … Đây không phải lỗi hệ thống" | Đổi ngày / hạng ghế, tìm lại |
| `no-match` | Có chuyến nhưng bộ lọc loại hết | "Có N chuyến … nhưng không chuyến nào khớp bộ lọc" + nút "Xóa bộ lọc" | Nới bộ lọc hoặc xóa bộ lọc |
| (lỗi nguồn) | Tìm chuyến thất bại (mạng/API lỗi) | Ở lại màn tìm kiếm, banner lỗi đỏ | Thử lại tìm kiếm |

Lỗi nguồn không bao giờ hiển thị dưới dạng "không có chuyến": `handleSearch`
bắt lỗi và giữ người dùng ở màn tìm kiếm kèm thông báo lỗi. Chỉ khi tìm
thành công mới sang màn kết quả, nên màn kết quả rỗng luôn là một trong hai
trạng thái trên, không phải lỗi.

## Ca kiểm thử

`TEST-CASES.md` (bộ handoff OTA) chưa được giao nên TC-04/TC-05 được định
nghĩa tại đây và kiểm bằng test trong
`apps/web/test/format-logic.test.ts`:

- **TC-04 — Lọc không gọi lại nguồn:** `filterAndSortOffers` chỉ làm việc
  trên dữ liệu đã tải (không có tham số mạng), không mutate mảng gốc, gọi
  lại nhiều lần cho cùng kết quả, lọc rỗng trả đủ chuyến theo giá rẻ nhất.
- **TC-05 — Phân biệt không-có-chuyến với lỗi nguồn:** `resultsEmptyState`
  trả `no-offers` khi nguồn 0 chuyến, `no-match` khi có chuyến nhưng lọc
  loại hết, `results` khi còn chuyến; giờ đến lệch ngày hiển thị đúng ngày
  đến (18/12 khác 17/12).
