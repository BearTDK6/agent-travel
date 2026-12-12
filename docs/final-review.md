# OTA-034 — Màn rà soát cuối và tạo đơn

Sau biểu mẫu hành khách/liên hệ (OTA-033), khách qua **màn rà soát cuối**
trước khi đơn được tạo. Nút "Rà soát trước khi giữ chỗ" chỉ qua được khi
biểu mẫu hợp lệ; tick đồng ý không còn nằm ở biểu mẫu.

## Màn rà soát hiển thị

- Chuyến bay: hãng/số chuyến, giờ khởi hành–đến (kèm ngày), thời lượng,
  điểm dừng; gói cước + điều kiện (hành lý, hoàn/đổi, mô tả điều kiện).
  Gói hiển thị lấy từ snapshot của báo giá (`quote.offer.selectedPackage`)
  nên sau đổi giá, bảng giá khớp tổng báo giá mới — không dùng gói cũ của
  màn kết quả.
- **Tổng theo từng hành khách**: mỗi khách một dòng (tên hiển thị, loại,
  em bé ghi người lớn đi cùng) với giá vé trước phí lấy từ
  `priceBreakdown` do BE trả — FE không tự định giá; thiếu dòng breakdown
  thì hiện "—", không bịa giá. Phí dịch vụ (khi cấu hình hiển thị tách
  dòng), tổng cho cả nhóm, liên hệ nhận thông tin đơn.
- **Thời gian**: hạn giữ báo giá kèm đếm ngược từng giây; quá hạn thì tick
  bị khóa, nút giữ chỗ tắt và màn hình yêu cầu quay lại chọn chuyến để
  nhận báo giá mới.

## Xác nhận gắn phiên bản báo giá (nghiệm thu OTA-034)

Tick đồng ý được ghi kèm **khóa phiên bản báo giá**
`quoteVersionKey = quoteId : tổng : phí dịch vụ : hạn báo giá : phiên bản điều khoản`
(`apps/web/src/logic.ts`). Nút "Giữ chỗ ngay" chỉ bật khi
`reviewConsentValid`: khóa đã tick khớp khóa báo giá hiện tại, báo giá
`ACTIVE` và chưa hết hạn; `hold()` kiểm tra lại trước khi gọi API tạo đơn
(kèm `expectedTotalPriceVnd` của OTA-019 để BE chặn lệch tổng).

Hệ quả: **đổi báo giá làm mất xác nhận cũ** — quay lại chọn gói khác,
chấp nhận giá mới (OTA-019) hay điều khoản đổi phiên bản đều khiến tick cũ
không còn khớp; nháp OTA-033 chỉ khôi phục tick khi khóa còn khớp, màn rà
soát hiện cảnh báo và khách phải tick lại cho báo giá hiện tại.

Giới hạn: khứ hồi chưa bán nên rà soát mới có một chặng; thanh toán thật
chưa bật (demo dữ liệu giả, không đặt vé/thu tiền thật).
