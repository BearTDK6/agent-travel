# Biểu mẫu hành khách và liên hệ (OTA-033)

TC-13/TC-14 được định nghĩa tại đây vì bộ TEST-CASES.md gốc chưa được giao.

## TC-13 — Ngày sinh theo chặng, liên kết em bé, tên hiển thị
- Tuổi tính tại **ngày khởi hành của chặng đã chọn** (không phải hôm nay):
  Người lớn ≥ 12, Trẻ em 2–<12, Em bé < 2. Sinh nhật tròn 2/12 đúng ngày bay
  tính là nhóm tuổi lớn hơn. Sai nhóm tuổi là **lỗi chặn**, chỉ đúng trường
  ngày sinh của hành khách đó (trước OTA-033 chỉ cảnh báo, vẫn gửi được).
- Em bé phải chọn **người lớn đi cùng** trong cùng đơn; mỗi người lớn tối đa
  1 em bé. Liên kết lưu ở `associatedAdultIndex` (chỉ số trong danh sách
  hành khách của đơn), cột `order_passengers.associated_adult_index`
  (NULL cho ADT/CHD và đơn cũ), hiển thị lại ở màn đơn hàng.
- Tên hiển thị trên vé = HỌ + tên, IN HOA, bỏ dấu (Đ→D), xem trước dưới từng
  hành khách; khách phải tick xác nhận tên hiển thị đúng giấy tờ. Sửa họ/tên
  sau khi xác nhận sẽ bỏ tick xác nhận.
- API kiểm tra lại toàn bộ (tuổi theo chặng từ báo giá, liên kết em bé) —
  client sửa tay không qua được.

## TC-14 — Lỗi đúng trường, quay lại không mất form
- Mọi lỗi gắn dưới đúng trường (`aria-invalid`, `aria-describedby`), gửi form
  sai sẽ focus trường lỗi đầu tiên theo thứ tự hiển thị.
- Nháp biểu mẫu (hành khách, liên hệ, 2 tick xác nhận) giữ trong bộ nhớ của
  phiên đang mở: quay lại chọn chuyến/gói rồi vào lại không mất form, miễn
  cơ cấu hành khách không đổi. Không lưu localStorage (PII không xuống đĩa);
  bắt đầu đặt chuyến mới thì xoá nháp.

## Chưa đạt / giới hạn
- OTA-013 (PO duyệt luồng/nội dung) còn mở: nội dung theo hiện hành, thương
  hiệu/phí/kênh hỗ trợ vẫn từ SystemConfig.
- Chặng về (khứ hồi) chưa bán: khi có, tuổi phải kiểm tra ở cả hai chặng —
  `validatePassengerForm` nhận một `departureDate`, gọi thêm cho chặng về.
- Tên hiển thị chỉ chuẩn hoá để khách xác nhận; chưa gửi lên hãng (fake).
