# OTA-009 — Hệ thống thiết kế (design system)

Issue: [#10](https://github.com/BearTDK6/agent-travel/issues/10) · Sprint S0 · FE/Design.
Tài liệu này mô tả token và component đang chạy thật trong
`apps/web/src/styles.css` + `apps/web/src/App.tsx`, được kiểm chứng bằng
`apps/web/test/design-system.test.ts`. Không chứa dữ liệu khách thật,
secret, PNR hay OTP.

Nguyên tắc: **một nguồn token duy nhất** ở `:root` trong `styles.css`.
Component lõi (card, nút, chip, ô nhập, dropdown, modal, alert, giá tiền,
badge, fieldset) chỉ dùng token, không ghi cứng giá trị. Ngoại lệ có chủ
đích: kích thước không nằm trên thang token (vd giá gói cước 21px, tiêu đề
hero 26px, padding 10px/14px/18px) giữ nguyên để không đổi diện mạo đã
nghiệm thu ở các issue trước — khi sửa các chỗ đó, ưu tiên đưa về token.

## Token

### Màu ngữ nghĩa

| Token | Giá trị seed | Dùng cho |
| --- | --- | --- |
| `--primary` | `#0b6e63` | Màu thương hiệu chính (SystemConfig ghi đè lúc chạy): nút chính, tiêu đề, focus ring, chip đang chọn |
| `--accent` | `#f26b3a` | Màu nhấn thương hiệu (SystemConfig ghi đè): **chỉ trang trí/viền**, không dùng làm màu chữ |
| `--accent-text` | `#ae4d2a` (fallback) | Chữ giá tiền và chữ nhấn: `color-mix(in srgb, var(--accent) 72%, black)` |
| `--bg` | `#f7f5f0` | Nền trang |
| `--surface` | `#fff` | Nền card/modal/dropdown/ô nhập |
| `--text` | `#1a2421` | Chữ chính |
| `--muted` | `#5c6b66` | Chữ phụ |
| `--border` | `#dfe5e1` | Viền |
| `--success` / `--success-bg` / `--success-border` / `--success-text` | `#1e7f4f` / `#e8f6ee` / `#b7e2c8` / `#14532d` | Trạng thái thành công |
| `--warning` | `#b7791f` | Cảnh báo dạng **trang trí/viền**, không dùng làm màu chữ |
| `--warning-text` | `#845716` (fallback) | Chữ cảnh báo: `color-mix(in srgb, var(--warning) 72%, black)` |
| `--warning-bg` / `--warning-border` | `#fff8e6` / `#f0dfae` | Nền/viền alert + badge cảnh báo |
| `--danger` / `--danger-bg` / `--danger-border` | `#c0392b` / `#fdecea` / `#f5c6c0` | Lỗi, badge nguy hiểm |
| `--info` / `--info-bg` / `--info-border` / `--info-text` | `#2563a8` / `#eaf2fb` / `#bfd8f2` / `#173f63` | Thông tin |

Vì sao có `--accent-text`/`--warning-text`: màu seed gốc làm chữ trên nền
trắng chỉ đạt `--accent` 3,03:1 và `--warning` 3,64:1 — **không đạt WCAG
AA (4,5:1)**. Bản chữ đậm hơn 72% qua `color-mix` đạt `--accent-text`
5,39:1 và `--warning-text` 6,26:1 trên trắng (5,91:1 trên `--warning-bg`).
Hex fallback khai **trước** dòng `color-mix` (bằng đúng kết quả trộn với
màu seed) cho trình duyệt cũ chưa hỗ trợ `color-mix`. Các màu chữ còn lại
trên trắng: `--primary` 6,13:1, `--muted` 5,60:1, `--danger` 5,44:1
(4,76:1 trên `--danger-bg`), `--success` 5,00:1, `--info` 6,12:1,
`--text` 15,93:1. Test tự tính lại tương phản từ hex trong `styles.css`
và sẽ fail nếu ai sửa token làm chữ xuống dưới 4,5:1.

### Thang đo

| Nhóm | Token | Giá trị |
| --- | --- | --- |
| Khoảng cách (thang 4px) | `--space-1` … `--space-6` | 4 / 8 / 12 / 16 / 20 / 24px |
| Bo góc | `--radius-sm` / `--radius-md` / `--radius-lg` / `--radius-pill` | 10 / 12 / 16 / 999px |
| Cỡ chữ | `--text-xs` / `--text-sm` / `--text-base` / `--text-lg` / `--text-xl` / `--text-2xl` | 12 / 14 / 16 / 18 / 20 / 24px |
| Đổ bóng | `--shadow-card` / `--shadow-popover` | card thường / dropdown + modal |
| Lớp xếp chồng | `--z-dropdown` / `--z-modal` / `--z-skip` | 20 / 50 / 100 |
| Kích thước chạm/điều khiển | `--touch-target` / `--control-height` | 44px / 46px |
| Bề rộng nội dung | `--container-max` | 1100px |
| Font | `--font-sans` | `"Be Vietnam Pro", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif` |

## Component và màn hình thật

| Component (class) | Token chính | Xuất hiện ở |
| --- | --- | --- |
| `.card` | `--surface`, `--radius-lg`, `--space-5`, `--shadow-card` | Mọi màn: tìm chuyến, kết quả, thanh toán/hành khách, đơn hàng, tra cứu, hỗ trợ nội bộ |
| `.btn` (`.primary`/`.ghost`/`.big`) | `--control-height`, `--radius-sm`, `--primary` | Mọi màn; nút chính của từng bước |
| `.chip` | `--touch-target`, `--radius-pill`, `--text-sm` | Bộ lọc hãng bay/khung giờ ở màn kết quả |
| `input`/`select`/`textarea` | `--control-height`, `--radius-sm`, `--surface` | Form tìm chuyến, hành khách/liên hệ, tra cứu OTP, ghi chú hỗ trợ |
| `.dropdown` | `--z-dropdown`, `--radius-md`, `--shadow-popover` | Danh sách sân bay (combobox) ở màn tìm chuyến |
| `.modal` + `.modal-backdrop` | `--z-modal`, `--radius-lg`, `--space-6`, `--shadow-popover` | Popup đổi giá khi chọn gói (modal duy nhất hiện tại); hàng nút `.modal-actions` dùng chung ở màn đơn/tra cứu/hỗ trợ |
| `.alert` (`.error`/`.warn`) | `--radius-sm`, `--danger-*`, `--warning-*` | Lỗi tìm chuyến/báo giá, cảnh báo ở màn kết quả + đơn hàng |
| `.package-price strong`, `.summary-card .total-line strong`, `.price-change strong`, `.compare-table td strong` | `--accent-text`, `tabular-nums` | Giá gói cước, tổng tiền tóm tắt, giá mới trong popup đổi giá, cột tổng bảng so sánh gói |
| `.badge` (`.danger`/`.warn`) | `--radius-pill`, `--text-xs`, `--danger-*`, `--warning-*` | Nhãn mức khẩn ở bàn hỗ trợ nội bộ (`#/ho-tro`) |
| `fieldset` | `--radius-md`, `--space-4` | Nhóm hành khách, kịch bản demo, form vận hành hỗ trợ |
| `.filter-toggle` + `.filters` | `--touch-target`, `--space-4` | Drawer bộ lọc màn kết quả trên mobile (xem dưới) |
| `.skip-link` | `--z-skip`, `--primary` | Liên kết bỏ qua nội dung cho bàn phím (OTA-048) |

## Breakpoint

| Mốc | Hành vi |
| --- | --- |
| 360px (điện thoại nhỏ) | Một cột; không tràn ngang toàn trang (OTA-069); header xuống dòng; drawer bộ lọc đóng mặc định, mở bằng nút "Bộ lọc" |
| ≤640px | Modal chiếm gần hết chiều cao, nút hành động xếp dọc full-width; giờ bay/gói cước co lại |
| ≤767px | Nút "Bộ lọc" hiện, panel `.filters` ẩn khi chưa có class `open` |
| ≥768px (tablet) | Lưới tuyến bay 4 cột, gói cước nhiều cột, panel bộ lọc **luôn hiện**, nút toggle ẩn bất kể trạng thái mở |
| ≥1024px (laptop) | Thanh toán 2 cột với thẻ tóm tắt dính (sticky); bàn hỗ trợ 2 cột |

## Drawer bộ lọc (màn kết quả)

- Nút **"Bộ lọc"** kèm số bộ lọc đang bật khi có (vd "Bộ lọc (2 đang
  bật)"), chỉ hiện ở ≤767px; `aria-expanded` phản ánh trạng thái,
  `aria-controls="results-filters"` trỏ tới panel.
- Panel ẩn trên mobile khi chưa mở (`display: none` — cả thị giác lẫn
  công nghệ hỗ trợ), mở thì hiện dạng flex như desktop.
- Phím **Esc** khi focus đang trong panel: đóng drawer và trả focus về
  nút toggle.
- Desktop không đổi hành vi: panel luôn hiện, nút ẩn, trạng thái mở
  không ảnh hưởng gì (kể cả khi xoay/resize từ mobile sang desktop).

## Popup cách ly (modal/dropdown)

- Toàn cục: `button, input, select, textarea { font: inherit; }` — điều
  khiển không bao giờ rơi về font mặc định của trình duyệt, dù render ở
  trang chính, dropdown, modal hay drawer.
- `.modal` và `.dropdown` tự khai lại `font-family: var(--font-sans)`,
  `font-size: var(--text-base)`, `color: var(--text)`,
  `background: var(--surface)` và `z-index` theo token
  (`--z-modal`/`--z-dropdown`), nên popup trông giống nhau bất kể mount ở
  đâu và không bị style của phần tử cha làm lệch.
- Focus: `:focus-visible` viền 3px `--primary` (OTA-048); modal đổi giá
  bẫy focus, Esc thoát an toàn và trả focus về nút đã mở.

## Giá tiền

- Mọi số tiền dùng `font-variant-numeric: tabular-nums` để chữ số thẳng
  cột khi giá thay đổi (giá gói, tổng, giá đổi, giờ bay, mã giữ chỗ).
- Giá hiển thị là **tổng cho cả nhóm khách** ("tổng cho N khách"), do BE
  tính bằng VND nguyên; FE không tự tính lại giá/hạn giữ (quy tắc cứng
  trong `AGENTS.md`). Phí dịch vụ tách dòng hay gộp theo
  `SystemConfig.serviceFeeDisplay`.
- Màu chữ giá là `--accent-text` (đạt AA), không phải `--accent` gốc.

## Font và offline

- **Không tải font ngoài**: `index.html` không có link font/CDN nào, nên
  giao diện chạy offline và không rò rỉ request bên thứ ba.
  `--font-sans` chỉ *ưu tiên* "Be Vietnam Pro" nếu máy người dùng đã cài
  sẵn; nếu không, rơi xuống `system-ui` → `-apple-system` → "Segoe UI" →
  Roboto → sans-serif mặc định — đều hỗ trợ dấu tiếng Việt tốt trên
  Windows/macOS/Android/iOS hiện hành.
- Ô nhập giữ `font-size: 16px` để iOS Safari không tự zoom khi focus
  (OTA-069).

## Màu thương hiệu qua SystemConfig

- `--primary`/`--accent` được `App.tsx` ghi đè lúc chạy từ
  `GET /api/v1/system-config` (`primaryColor`/`accentColor`); giá trị
  trong `styles.css` chỉ là seed mặc định khớp `DEFAULT_SYSTEM_CONFIG`,
  không hard-code thương hiệu trong component.
- `normalizeSystemConfig` (logic.ts) chỉ nhận màu `#RGB` hoặc `#RRGGBB`
  (có trim khoảng trắng); dạng 4/5/7/8 ký tự (hex có alpha), tên màu hay
  chuỗi lạ đều rơi về seed — màu trong suốt sẽ phá giả định tương phản
  của token chữ.
- **Khi PO đổi màu thương hiệu**: `--accent-text` tự suy ra bằng
  `color-mix` 72% từ `--accent` lúc chạy (khai lại trên `.app` trong
  `styles.css`, nơi `App.tsx` đặt inline `--accent` từ SystemConfig —
  khai chỉ ở `:root` sẽ luôn trộn theo màu seed; trình duyệt cũ không
  có `color-mix` giữ hex fallback của seed) nên thường vẫn đạt AA,
  nhưng PO/FE phải kiểm tra lại
  tương phản của `--primary` (chữ nút/tiêu đề trên trắng và chữ trắng
  trên `--primary`) và `--accent-text` sau khi đổi — màu chính quá nhạt
  sẽ không đạt 4,5:1 dù token đúng. Test tương phản chỉ khóa màu seed.

## Cách xem ví dụ

Chạy web dev (cần API cho dữ liệu thật; giao diện vẫn hiện khi API chưa
sẵn sàng, tìm chuyến sẽ báo lỗi):

```bash
pnpm dev          # web :5173, api :3001, worker (README.md)
# hoặc bản demo đầy đủ:
docker compose up --build -d   # web :3000
```

- **360px**: mở DevTools của trình duyệt → chế độ thiết bị (device
  toolbar) → đặt bề rộng 360px, hoặc dùng điện thoại thật cùng mạng LAN
  mở `http://<IP-máy>:3000`. Kiểm tra: màn tìm chuyến (dropdown sân bay),
  màn kết quả (nút "Bộ lọc" + drawer + Esc, chip, bảng so sánh gói cuộn
  ngang trong hộp), popup đổi giá (chọn kịch bản "Đổi giá" ở màn tìm
  chuyến rồi chọn gói), màn hành khách/tóm tắt tổng tiền, `#/tra-cuu`,
  `#/ho-tro` (badge, form vận hành).
- **Laptop (≥1024px)**: cùng các màn trên ở bề rộng đầy đủ — panel bộ
  lọc luôn hiện và không có nút toggle, thanh toán 2 cột + tóm tắt
  sticky, modal/dropdown đổ bóng `--shadow-popover` trên nền mờ.

## Giới hạn chưa chứng minh

- Bộ test hiện tại là source-assertion + tính tương phản từ hex, **chưa
  chạy trình duyệt thật**: `color-mix`, drawer, focus trả về và hiển thị
  360px trên Safari/Android thật thuộc phạm vi kiểm chứng của issue
  [#78](https://github.com/BearTDK6/agent-travel/issues/78) (Docker/trình
  duyệt trên máy công ty). Trước khi mở bán thật cần QA bằng trình duyệt
  thật theo danh sách màn/popup ở mục "Cách xem ví dụ".
- Tương phản chỉ được khóa tự động cho màu seed; màu thương hiệu PO đổi
  sau này cần kiểm tra thủ công như mục trên.
