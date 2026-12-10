# Danh mục sân bay & hãng (OTA-015, #16)

## Phạm vi đã triển khai (không cần đối tác)

- `apps/api/src/catalog.ts` là nguồn phục vụ hiện tại: 22 sân bay VN đang
  khai thác thương mại chính (HAN, SGN, DAD, CXR, PQC, HPH, VCA, HUI, VII,
  DLI, VDO, THD, VDH, VCL, UIH, TBB, PXU, BMV, VCS, VKG, CAH, DIN) + SQH
  (Nà Sản, `active=false` để kiểm chứng mã vô hiệu), và 5 hãng VN
  (VN, VJ, QH, VU, BL). Mỗi sân bay có tên tiếng Việt có dấu, thành phố,
  `countryCode=VN`, `timezone=Asia/Ho_Chi_Minh`, alias tìm kiếm.
- `GET /api/v1/airports?q=` — tìm theo mã IATA/tên/thành phố/alias, có dấu
  hay không dấu đều được (`HAN`, `Hà Nội`, `ha noi`, `noi bai` → Nội Bài;
  `sài gòn` → SGN). Query rỗng trả toàn bộ catalog active (HAN, SGN đầu —
  giữ nguyên thứ tự demo). Mã không tồn tại/inactive trả `[]`.
- `GET /api/v1/airlines?q=` — tương tự cho hãng (`vietjet` → VJ).
- `POST /api/v1/flight-searches` reject mã sân bay không có trong catalog
  hoặc inactive (400), như trước.
- Migration/seed: `runMigrations` tạo bảng `airports`/`airlines` và upsert
  idempotent từ catalog trong code (không xóa row cũ). API vẫn đọc từ
  catalog trong code ở giai đoạn này; DB là bản mirror cho mapping
  provider/admin sau này.

## Giới hạn / phần cần đối tác (chưa đạt)

- Đây là danh mục **tự biên soạn** cho demo S0/phát triển S1, chưa phải
  nguồn dữ liệu có giấy phép. Trước khi bán thật cần: nguồn được phép dùng
  (điều kiện nghiệm thu gốc của #16), đối chiếu mã/tên với BGT/Airdata khi
  tích hợp thật (OTA-002/016), và quy trình cập nhật khi sân bay/hãng thay
  đổi (vd hãng mới, sân bay đóng/mở lại).
- Chưa có sân bay quốc tế, chưa có tọa độ/terminal, chưa có admin CRUD —
  ngoài phạm vi OTA-015 phần không cần đối tác.
