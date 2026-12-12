# OTA-069 — Hoàn thiện di động và hiệu năng (biên bản)

Issue: [#70](https://github.com/BearTDK6/agent-travel/issues/70) · Sprint S5 · FE.
Phụ thuộc OTA-059/OTA-060 đã đóng. Biên bản này không chứa dữ liệu khách
thật, secret, PNR hay OTP.

## Đã làm

### Tách bundle

- Màn hình hỗ trợ nội bộ (`SupportScreen`) chuyển sang nạp lười bằng
  `React.lazy` + `Suspense` (trạng thái chờ có `role="status"`). Khách đặt
  vé không còn tải code công cụ nội bộ trong bundle đầu; nhân viên mở
  `#/ho-tro` mới tải chunk riêng. Hash vẫn không chứa token (OTA-047).
  QA #130 bổ sung error boundary quanh chunk: tải chunk lỗi (mất mạng,
  deploy đổi hash khi tab đang mở) hiện thẻ khôi phục "Tải lại trang /
  Về tìm chuyến" thay vì trắng màn hình.
- Đo bằng `vite build` thật trên cùng máy, trước/sau thay đổi này:

  | Asset tải đầu | Trước | Sau |
  | --- | --- | --- |
  | JS chính | 340,81 kB (gzip 99,45 kB) | 322,74 kB (gzip 96,35 kB) |
  | CSS | 14,59 kB (gzip 3,48 kB) | 16,15 kB (gzip 3,86 kB) |
  | Chunk hỗ trợ nội bộ | (nằm trong JS chính) | 22,26 kB (gzip 5,95 kB), chỉ tải khi mở màn hình nội bộ |

  JS đầu giảm 18,07 kB (gzip giảm 3,10 kB, đã gồm error boundary
  QA #130); CSS tăng do lớp vá 360px, tổng gzip tải đầu vẫn giảm
  khoảng 2,72 kB.

### Tối ưu danh sách

- Kết quả chuyến bay render theo đợt 10 chuyến (`OFFER_PAGE_SIZE`,
  helper thuần `visibleOffers`/`nextShownCount` trong `logic.ts`), nút
  "Xem thêm N chuyến (còn M chuyến chưa hiện)" là `<button>` thật; dòng
  đếm `aria-live` nói rõ đang hiện bao nhiêu chuyến đầu. Đổi tìm kiếm,
  bộ lọc hay sắp xếp thì quay về đợt đầu và đóng bảng so sánh gói đang mở.
  Phân đợt chỉ cắt danh sách đã lọc/sắp xếp — không đổi thứ tự, không
  đổi giá, không gọi thêm API.
- Thẻ chuyến và thẻ ca hỗ trợ dùng `content-visibility: auto` +
  `contain-intrinsic-size` để trình duyệt bỏ qua layout/paint phần ngoài
  màn hình. Đây là cải tiến lũy tiến: Safari cũ không hỗ trợ thì bỏ qua,
  giao diện vẫn đúng.

### Di động 360px, bàn phím

- Chống tràn ngang toàn trang: `overflow-x: clip` trên `body` (kèm dự
  phòng `hidden`), con của grid/flex `min-width: 0`, chuỗi dài không
  khoảng trắng (mã, email, ghi chú, điều kiện gói) `overflow-wrap:
  anywhere`, tổng tiền xuống dòng dưới nhãn thay vì tràn, giá gói/giá đổi
  giá được phép ngắt, select lọc và input không vượt khung, modal không
  vượt 100% chiều ngang, `viewport-fit=cover` + đệm `safe-area-inset`
  cho máy có tai thỏ.
- Nội dung vốn rộng (thanh bước đặt vé, bảng so sánh gói cước) cuộn trong
  khung riêng của nó, không kéo cả trang. Ở ≤640px bảng so sánh thu còn
  tối thiểu 420px trong khung cuộn, giờ bay 20px, cột thời lượng tối
  thiểu 48px — giờ đi/đến và tổng tiền vẫn đọc được ở 360px.
- Input/select/textarea cỡ chữ 16px để Safari iOS không tự phóng to khi
  chạm vào ô nhập; nút bấm `touch-action: manipulation` bỏ độ trễ
  double-tap trên Android/Safari.
- Bàn phím giữ nguyên nền OTA-048 (skip-link, combobox sân bay, modal đổi
  giá bẫy focus/Esc, `:focus-visible`, vùng chạm ≥44px) và được test
  nguồn khóa lại. Khi nút "Xem thêm" biến mất sau đợt cuối, focus chuyển
  về dòng đếm kết quả thay vì rơi về `body`.
- Chiều về: bản demo hiện chỉ bán một chiều (quy tắc ghép cặp khứ hồi đã
  có test ở OTA-023, UAT khứ hồi chờ ở #98). Lớp CSS trên áp dụng cho cả
  thẻ chuyến chiều về khi tìm khứ hồi mở, vì dùng chung `OfferSummary`
  và hàng tổng tiền; chưa có màn hình chiều về để chụp/kiểm chứng riêng.

## Kiểm chứng đã chạy (VM)

- `apps/web/test/mobile-performance.test.ts`: 11 test — phân đợt (đợt
  đầu, đợt cuối lẻ, danh sách ngắn/rỗng, kẹp số đếm bất thường, giữ
  nguyên thứ tự), khóa nguồn cho lazy chunk, nút xem thêm, các guard
  360px, `content-visibility`, và nền bàn phím OTA-048.
- Toàn bộ lint/typecheck/test/build của repo chạy thật trước khi push
  (kết quả ghi trong comment issue #70).

## Chưa kiểm chứng — cần QA/pilot chạy lại

- **Chưa test trên Safari iOS và Android thật** (VM không có thiết bị):
  cần kiểm tra trên máy thật hoặc BrowserStack tương đương — mở trang
  360px (hoặc máy nhỏ nhất của pilot), tìm chuyến, cuộn danh sách, bấm
  "Xem thêm", mở so sánh gói, nhập form hành khách (không bị phóng to,
  không tràn ngang), mở `#/ho-tro` (chunk nội bộ tải được), quay ngang.
- Chưa đo Core Web Vitals/Lighthouse trên mạng di động thật; số liệu
  bundle ở trên là kích thước build, không phải thời gian tải thực tế.
- `content-visibility` trên Safari bản cũ bị bỏ qua (không lỗi), nhưng
  hiệu quả cuộn danh sách dài trên Safari cần xác nhận trên thiết bị.
