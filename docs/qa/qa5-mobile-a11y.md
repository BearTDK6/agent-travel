# QA5 — Mobile / Accessibility / Diễn tập demo sếp (issue #77)

- **Vai:** qa5 (mobile/accessibility/diễn tập demo) · **Deadline:** demo 9h 2026-12-11, web cổng 3000
- **Nền kiểm tra:** scaffold `main` `54ed782` (OTA-014). FE thật đang ở branch `dev2-fe`, **chưa merge** tại thời điểm viết.
- **Nguồn chuẩn:** `kickoff/design-ota009.md` (OTA-009, #10) — mobile-first 360px, token màu Muse Travel, component inventory, mục Accessibility; README scaffold (HAN→SGN fake, `docker compose up --build`, web :3000).
- **Phạm vi file của qa5:** chỉ file này. Không sửa `apps/web`, README, compose.

> **Trạng thái trung thực:** trên `54ed782`, `apps/web` mới là trang scaffold (tên thương hiệu + tagline + tuyến mẫu từ SystemConfig). Chưa có màn tìm chuyến/kết quả/gói giá/form khách/modal đổi giá/HELD/UNKNOWN để kiểm chứng thật. Toàn bộ checklist dưới đây là **tiêu chí nghiệm thu + kịch bản diễn tập** để chạy ngay khi FE merge; mục 6 liệt kê rõ phần nào **phải chờ FE merge** mới kết luận đạt/không đạt. Không mục nào trong file này được coi là "đã pass trên trình duyệt" cho tới khi có bằng chứng ở mục 6.

---

## 1. Ma trận thiết bị / viewport

| # | Viewport | Cách kiểm | Ưu tiên demo |
|---|---|---|---|
| V1 | **360×740** (chuẩn mobile-first OTA-009) | DevTools device toolbar + 1 máy Android thật nếu có | Bắt buộc |
| V2 | **390×844** (iPhone phổ biến) | DevTools + Safari iOS thật nếu có | Bắt buộc |
| V3 | **1280×800** desktop (máy chiếu/TV phòng họp) | Trình duyệt thật, zoom 100% | Bắt buộc — sếp xem chủ yếu ở đây |
| V4 | 768 / 1440 | DevTools | Nên kiểm nếu còn giờ |
| V5 | Zoom 200% ở 1280 (≈640 CSS px) | Ctrl/Cmd `+` | Nên kiểm (a11y) |

Quy tắc chung mọi viewport: **không cuộn ngang** (`document.documentElement.scrollWidth <= innerWidth`), không che nội dung bởi banner demo/sticky bar/toast, giá tiền + giờ bay + mã sân bay không bị cắt cụt/ellipsis.

## 2. Checklist mobile 360/390px + desktop 1280

Đánh dấu: `[ ]` chưa kiểm (chờ FE) · `[x]` đạt kèm bằng chứng · `[!]` lỗi kèm ảnh chụp + bước tái hiện.

### 2.1. Khung chung mọi màn
- [ ] Banner "Dữ liệu giả lập — bản demo" hiện ở mọi màn S0, không che CTA/nội dung, không đẩy layout nhảy khi tải xong.
- [ ] Không tràn ngang ở 360/390/1280, kể cả khi: tên hãng dài, giá tổng 8–9 chữ số (vd `12.345.678 ₫`), giờ `23:55 → 01:10 +1 ngày`, modal/drawer đang mở.
- [ ] Vùng chạm ≥ 44×44px, khoảng cách target ≥ 8px (nút đổi chiều HAN⇄SGN, +/- khách, checkbox điều kiện, nút đóng drawer/modal).
- [ ] Sticky bottom bar (results/checkout/order): luôn thấy **giá tổng nhóm + CTA chính** trong tầm ngón cái; không che trường form cuối/checkbox/nút phụ khi cuộn tới cuối trang (có padding-bottom đủ).
- [ ] Desktop 1280: container ≤1200px, checkout/order có cột phải tóm tắt + giá cố định; results có cột lọc trái; không kéo giãn card quá rộng, không khoảng trắng chết.
- [ ] Cùng component mobile/desktop (khác breakpoint), không fork giao diện; hover chỉ là tăng cường — mọi thao tác làm được bằng chạm/click/bàn phím.
- [ ] Drawer/bottom-sheet (lọc, gói giá, điều kiện vé) và popup Ant Design không bị Tailwind preflight reset (mất padding/viền/nút đóng) — tiêu chí nghiệm thu OTA-009.
- [ ] Font Be Vietnam Pro (hoặc fallback system-ui) hiển thị đủ dấu tiếng Việt; số tiền/giờ dùng `tabular-nums`, đếm ngược không làm nhảy layout.

### 2.2. Tìm chuyến (`/ve-may-bay`)
- [ ] AirportPicker: gõ "HAN"/"Hà Nội"/"SGN"/"Sài Gòn" đều ra gợi ý mã + tên; chọn bằng chạm và bằng phím mũi tên + Enter; đổi chiều HAN⇄SGN một chạm, không mất ngày/khách đã chọn.
- [ ] DatePicker: lịch tháng vừa 360px không tràn, chặn ngày quá khứ, thứ/ngày tiếng Việt; ngày đã chọn đọc rõ.
- [ ] PassengerPicker: tăng/giảm ADT/CHD/INF, chặn INF > ADT và vượt tổng khách tối đa, có giải thích tuổi; nút +/- đủ 44px, không bấm nhầm hàng kề.
- [ ] Nút "Tìm chuyến": loading rõ, khóa chống bấm đúp; lỗi mạng có thông điệp + thử lại, không trắng trang.

### 2.3. Kết quả (`/chuyen-bay`) — giá tổng + CTA
- [ ] Mỗi FlightCard: hãng + số hiệu, giờ đi/đến (+1 ngày nếu qua đêm), thời lượng, điểm dừng, **giá tổng cho cả nhóm** là giá chính kèm "cho N khách"; không lấy giá/người làm giá chính.
- [ ] Định dạng VND: số nguyên, dấu chấm nghìn, hậu tố `₫`, không thập phân; giá không bị cắt ở 360px kể cả nhóm nhiều khách.
- [ ] Hai chuyến trùng số hiệu khác giờ phân biệt được bằng giờ/giá; sắp xếp/lọc (hãng, khung giờ, bay thẳng, giá/giờ) cập nhật danh sách + số kết quả.
- [ ] Trạng thái: skeleton khi tải, rỗng (không chuyến) có hướng dẫn đổi ngày, lỗi + thử lại, kết quả hết hạn thì mời tìm lại — không hiện giá cũ như còn hiệu lực.
- [ ] CTA "Chọn gói giá" dễ bấm, không bị sticky bar/toast che; SearchSummaryBar sửa nhanh tuyến/ngày/khách mà giữ bộ lọc còn hợp lệ.

### 2.4. Gói giá (drawer/modal từ FlightCard)
- [ ] FarePackageCard: tên gói, hành lý xách tay/ký gửi, đổi/hoàn tóm tắt + mở chi tiết, giá tổng nhóm + chênh lệch so gói rẻ nhất.
- [ ] Hai gói cùng hạng đặt chỗ khác hành lý phân biệt rõ bằng hành lý/quyền lợi (không chỉ màu); gói hết chỗ khóa chọn kèm lý do.
- [ ] PriceBreakdown khớp snapshot BE: theo loại khách ADT/CHD/INF, thuế/phí, phí dịch vụ (nếu cấu hình bật, tách dòng), tổng cộng đúng từng đồng; FE không tự tính lại lệch BE.
- [ ] Drawer ở 360px cuộn được nội dung dài, nút chọn gói dính đáy drawer, đóng bằng nút X / chạm nền / Esc (desktop), đóng xong trả focus về nút "Chọn gói giá" của đúng card.

### 2.5. Form khách + xác nhận (`/dat-ve/hanh-khach`, `/dat-ve/xac-nhan`)
- [ ] PassengerForm từng khách: họ tên không dấu theo giấy tờ + hướng dẫn ví dụ, ngày sinh, giới tính; bàn phím mobile đúng loại (`inputmode`/autocomplete: email, tel, name), không tự zoom iOS khi focus (font input ≥16px).
- [ ] Validate tại chỗ: lỗi hiện cạnh trường, không mất dữ liệu đã nhập khi lỗi; submit lỗi thì focus trường lỗi đầu tiên + tóm tắt lỗi ở đầu form.
- [ ] ContactForm email/SĐT; sai định dạng báo rõ, không gửi được khi chưa hợp lệ.
- [ ] OrderSummary: mobile dính đáy, desktop cột phải; hành trình + gói + tổng tiền + hạn quote luôn khớp màn trước.
- [ ] TermsAcceptance: đọc được điều kiện vé + phiên bản, checkbox đủ vùng chạm, chưa tick thì không gửi giữ chỗ được và biết vì sao.
- [ ] Nút gửi giữ chỗ khóa khi đang gửi (chống trùng), bấm đúp không tạo 2 đơn; mạng lỗi thì thông điệp rõ, **không tự gửi lại Book**.

### 2.6. Modal đổi giá (price-change)
- [ ] Khi giá/quyền lợi đổi: modal bắt buộc xác nhận lại, hiện **giá cũ → giá mới** (và mất quyền lợi hành lý nếu có), chênh lệch rõ; không âm thầm cập nhật tổng ở nền.
- [ ] Hai lựa chọn rõ ràng: "Chấp nhận giá mới" đi tiếp theo giá mới; "Từ chối / quay lại kết quả" không giữ chỗ theo giá cũ.
- [ ] Modal vừa 360px không tràn, nút chính/phụ đủ 44px không bấm nhầm, không đóng được bằng chạm nền/Esc để lách xác nhận (nếu thiết kế cho đóng thì đóng = từ chối, phải ghi rõ).
- [ ] Sau chấp nhận: mọi nơi (summary, sticky bar, breakdown) cùng một tổng mới khớp BE.

### 2.7. Trạng thái đơn (`/don-hang/:id`) — HELD / UNKNOWN
- [ ] PENDING: tiến trình "đang gửi yêu cầu giữ chỗ", không hiện mã giữ chỗ giả định, không cho bấm gửi lại.
- [ ] **HELD:** mã đơn + mã giữ chỗ + hạn giữ đếm ngược đồng bộ `serverTime` (lệch giờ máy khách không làm sai hạn), bước tiếp theo rõ, badge icon + chữ "Đã giữ chỗ" (không chỉ màu xanh).
- [ ] **UNKNOWN:** thông điệp nguyên văn ý "Đang kiểm tra đặt chỗ. Anh/chị vui lòng không đặt lại.", khóa mọi nút đặt lại/thanh toán/gửi Book mới, có hướng dẫn chờ/liên hệ hỗ trợ (theo SystemConfig), badge icon + chữ phân biệt với HELD/REJECTED.
- [ ] REJECTED/EXPIRED: lý do dễ hiểu + hành động tìm chuyến khác; hết hạn giữ thì trạng thái đổi rõ, không còn đếm ngược âm.
- [ ] Reload / mở lại URL đơn cùng phiên: hiển thị đúng đơn đã lưu (HELD vẫn HELD, UNKNOWN vẫn UNKNOWN), không tạo đơn mới, không mất mã giữ chỗ.
- [ ] Nút tải lại trạng thái chỉ đọc (không gửi Book mới); URL không chứa giấy tờ/OTP/PNR.

## 3. Checklist accessibility

### 3.1. Tương phản màu Muse Travel (đã tính từ token OTA-009)

Tỉ lệ tương phản WCAG tính trực tiếp từ mã màu trong design (chưa đo trên UI thật — chờ FE):

| Cặp màu | Tỉ lệ | Kết luận |
|---|---|---|
| Chữ chính `#1A2421` / nền `#F7F5F0` | 14.62:1 | Đạt AA/AAA |
| Chữ chính `#1A2421` / trắng | 15.93:1 | Đạt AA/AAA |
| Chữ phụ `#5C6B66` / trắng · / nền | 5.60 · 5.14:1 | Đạt AA chữ thường |
| Primary `#0B6E63` / trắng (và trắng trên primary) | 6.13:1 | Đạt AA — nút chính chữ trắng OK |
| Primary-hover `#09594F` / trắng | 8.22:1 | Đạt AA/AAA |
| Success `#1E7F4F` / trắng (HELD) | 5.00:1 | Đạt AA chữ thường |
| Danger `#C0392B` / trắng (lỗi/REJECTED) | 5.44:1 | Đạt AA chữ thường |
| Info `#2563A8` / trắng (UNKNOWN) | 6.12:1 | Đạt AA chữ thường |
| **Accent `#F26B3A` / trắng (giá tổng, CTA nhấn)** | **3.03:1** | **Chỉ đạt chữ lớn (≥24px, hoặc ≥18.66px bold) ở ngưỡng 3:1, sát ngưỡng. KHÔNG đạt AA cho chữ thường/nhỏ** |
| **Warning `#B7791F` / trắng (đổi giá, sắp hết hạn)** | **3.64:1** | **Chỉ đạt chữ lớn/icon; KHÔNG đạt AA chữ thường** |
| Viền `#DFE5E1` / trắng | 1.28:1 | Chỉ là viền trang trí; không dùng làm dấu hiệu duy nhất của input/trạng thái chọn |

Hệ quả bắt buộc kiểm khi FE merge:
- [ ] Giá tổng dùng accent chỉ khi cỡ chữ lớn (token 28px) và/hoặc bold; dòng phụ "cho N khách", chênh lệch giá, badge ưu đãi chữ nhỏ **không** dùng accent trên trắng (đổi sang chữ chính/primary hoặc nền đậm chữ trắng đã kiểm).
- [ ] Nút CTA nền accent chữ trắng (3.03:1) không đạt AA nếu chữ nút < chữ lớn — ưu tiên nút chính primary `#0B6E63`; nếu giữ accent phải tăng cỡ/bold hoặc làm đậm màu và đo lại.
- [ ] Cảnh báo đổi giá/sắp hết hạn: chữ warning cỡ thường trên trắng/trên nền vàng nhạt đều rủi ro — dùng chữ chính trên nền warning nhạt + icon, hoặc warning đậm hơn; đo lại cặp thực tế trên UI.
- [ ] Trạng thái không chỉ bằng màu: HELD/UNKNOWN/REJECTED/price-change luôn kèm icon + nhãn chữ; gói được chọn có dấu hiệu ngoài màu (viền đậm/dấu tick/chữ "Đã chọn").
- [ ] Focus ring 2px primary + offset nhìn rõ trên nền trắng, nền `#F7F5F0` và trên card; không bị `outline: none` triệt tiêu.

### 3.2. Bàn phím & focus
- [ ] Đi hết luồng demo chỉ bằng bàn phím: Tab theo thứ tự đọc, Shift+Tab quay lại, Enter/Space kích hoạt, mũi tên trong AirportPicker/lịch/bộ chọn khách, Esc đóng drawer/modal (trừ modal đổi giá theo 2.6).
- [ ] Drawer/modal bẫy focus (Tab không thoát ra nền), mở thì focus vào tiêu đề/nút đầu tiên, đóng thì trả focus về phần tử mở.
- [ ] Không bẫy bàn phím ở lịch chọn ngày/bộ lọc; skip-link hoặc landmark (`main`, `nav`, heading hierarchy h1→h2) để nhảy nhanh.
- [ ] Submit form lỗi: focus trường lỗi đầu tiên; sau khi giữ chỗ thành công focus/đọc được tiêu đề trạng thái đơn.

### 3.3. Label, lỗi form, screen reader
- [ ] Mọi input có `<label>` gắn `for/id` (không chỉ placeholder); nhóm khách có legend/tiêu đề "Hành khách 1 — Người lớn" đọc được.
- [ ] Lỗi form gắn `aria-describedby`, trường lỗi có `aria-invalid`, tóm tắt lỗi có `role="alert"` hoặc được focus tới.
- [ ] `aria-live="polite"`: thông báo khi giá thay đổi (đọc đủ "giá cũ …, giá mới …, tổng … đồng cho N khách"), khi trạng thái đơn chuyển PENDING→HELD/UNKNOWN, khi lọc cập nhật số kết quả.
- [ ] Giá đọc đầy đủ cho screen reader (aria-label "tổng 1.234.000 đồng cho 2 khách"), không đọc rời từng ký tự `₫`; giờ đọc kèm "+1 ngày" khi qua đêm.
- [ ] Icon trang trí `aria-hidden`, icon trạng thái có nhãn chữ đi kèm; ảnh/logo có alt; `prefers-reduced-motion` tắt animation không thiết yếu.
- [ ] Kiểm nhanh bằng 1 screen reader thật (NVDA/VoiceOver) ở luồng: tìm → chọn gói → lỗi form → HELD và UNKNOWN. (Chờ FE; nếu không kịp trước demo, ghi rõ là chưa kiểm, không tuyên bố đạt a11y.)

## 4. Kịch bản diễn tập demo (như sếp sẽ xem)

Bối cảnh: company server, `git pull` + `docker compose up --build -d`, mở `http://<server>:3000` trên màn hình phòng họp (1280), điện thoại dự phòng mở sẵn cùng URL ở 390px. Tổng thời lượng mục tiêu **7–10 phút**. Dữ liệu giả HAN→SGN, nói rõ ngay từ đầu. Chuẩn bị trước: ngày bay mẫu còn chuyến, 2 khách (1 ADT + 1 CHD) để khoe giá tổng nhóm, kịch bản đổi giá và UNKNOWN biết cách kích hoạt (theo cơ chế fake provider/FE cung cấp — xác nhận lại với dev1/dev2 trước giờ demo, ghi cách kích hoạt vào đây khi rõ).

| Bước | Thao tác trình diễn | Tiêu chí ĐẠT | Tiêu chí KHÔNG ĐẠT |
|---|---|---|---|
| 0. Mở đầu (30s) | Mở :3000, chỉ banner dữ liệu giả + thương hiệu Muse Travel từ SystemConfig | Trang tải < ~5s, banner rõ, không lỗi console đỏ, không trắng trang | Trắng trang/lỗi kết nối API; banner thiếu (sếp tưởng vé thật) |
| 1. Tìm chuyến | HAN→SGN, chọn ngày mẫu, 1 ADT + 1 CHD, phổ thông, bấm Tìm | Ra danh sách chuyến, giá là **tổng cho 2 khách**, giờ/thời lượng/điểm dừng rõ | Không ra chuyến; giá/người làm giá chính; tràn ngang/vỡ layout |
| 2. Lọc & phân biệt chuyến | Lọc hãng/khung giờ; chỉ 2 chuyến trùng số hiệu khác giờ | Danh sách + số kết quả cập nhật; phân biệt được bằng giờ/giá | Lọc không ăn; hai chuyến trông giống hệt không giải thích được |
| 3. Chọn gói giá | Mở gói giá 1 chuyến; so 2 gói cùng hạng khác hành lý; mở breakdown | Hành lý/đổi-hoàn/chênh lệch rõ; breakdown cộng đúng tổng | Gói giống nhau không phân biệt; tổng breakdown ≠ giá card |
| 4. Nhập hành khách | Điền 2 khách + liên hệ; cố tình để trống 1 trường rồi sửa | Lỗi tại chỗ + focus đúng trường; sửa xong đi tiếp, dữ liệu không mất | Submit lỗi trắng trang/mất dữ liệu; không biết sai ở đâu |
| 5. Xác nhận & giữ chỗ | Xem lại tổng + điều kiện, tick chấp thuận, gửi giữ chỗ | PENDING ngắn → **HELD**: mã đơn, mã giữ chỗ, hạn giữ đếm ngược, bước tiếp theo | Treo PENDING; lỗi không thông điệp; bấm đúp ra 2 đơn |
| 6. Reload đơn | F5 trang đơn, mở lại URL đơn | Vẫn đúng đơn HELD, cùng mã/hạn giữ | Mất đơn, về trang tìm, hoặc tạo đơn mới |
| 7. Đổi giá | Kích hoạt kịch bản price-change, đi tới bước xác nhận | Modal giá cũ → giá mới bắt xác nhận; chấp nhận thì tổng mới khớp mọi nơi; (nói thêm nhánh từ chối) | Giá âm thầm đổi; modal đóng lách được; tổng các nơi lệch nhau |
| 8. Mất phản hồi | Kích hoạt kịch bản UNKNOWN | Màn UNKNOWN: "không đặt lại", khóa nút đặt lại/thanh toán, hướng dẫn chờ/hỗ trợ | Hiện như lỗi thường mời đặt lại (rủi ro trùng Book) hoặc hiện PNR đoán |
| 9. Mobile (1 phút) | Chuyển sang điện thoại 390px, lặp nhanh bước 1→3 | Một cột, giá tổng + CTA dính đáy dễ bấm, không tràn ngang | Phải zoom/cuộn ngang; CTA bị che; chữ giá bị cắt |
| 10. Kết | Tóm tắt: fake provider, chưa thu tiền/xuất vé, bước tiếp theo BGT thật cần hợp đồng/sandbox | Sếp hiểu phạm vi S0 và việc cần quyết (thương hiệu, phí, hỗ trợ) | Sếp tưởng đã bán vé thật/thu tiền được |

Ghi kết quả diễn tập: ngày/giờ, commit/build đã chạy, từng bước đạt/không đạt, ảnh chụp 360/390/1280 ở bước 1/3/5/7/8. Diễn tập ít nhất **1 lần trọn vẹn trên đúng máy/mạng sẽ demo** trước 9h; lý tưởng tối 2026-12-10 sau khi FE merge + sáng 2026-12-11 kiểm nhanh bước 0/1/5.

## 5. Phương án dự phòng khi một bước lỗi lúc demo

Nguyên tắc: **không sửa code trực tiếp trước mặt sếp, không đoán trạng thái đơn, không bấm đặt lại khi UNKNOWN.** Chuyển kịch bản trong ≤30 giây, ghi nhận lỗi để xử lý sau.

| Tình huống | Xử lý ngay tại chỗ | Kịch bản thay thế |
|---|---|---|
| Trang :3000 không tải / trắng trang | Reload 1 lần (Ctrl+F5); kiểm nhanh tab khác/máy khác cùng URL | Chuyển sang điện thoại đã mở sẵn; nếu cả hai chết: trình bày bằng ảnh chụp diễn tập + kiến trúc/compose, hẹn demo lại sau khi khôi phục |
| API lỗi, tìm chuyến không ra kết quả | Đổi ngày mẫu khác, giảm về 1 ADT, tìm lại 1 lần | Kể luồng bằng màn đã tải sẵn/ảnh chụp; nhấn mạnh fake provider + healthcheck, không hứa giờ sửa cụ thể |
| Giá/breakdown lệch nhau | Dừng bước đó, **không** giải thích vòng vo; ghi nhận là lỗi cần sửa | Bỏ qua chi tiết breakdown, đi tiếp luồng giữ chỗ nếu tổng chính nhất quán; nếu tổng cũng lệch → chuyển ảnh chụp |
| Form khách lỗi/kẹt | Reload trang form, điền lại bộ dữ liệu mẫu ngắn (1 ADT) | Giảm còn 1 khách cho trọn luồng; phần CHD/INF nói bằng checklist |
| Giữ chỗ treo PENDING lâu | Chờ tối đa ~20–30s, bấm tải lại trạng thái (chỉ đọc) 1 lần, **không** gửi lại Book | Coi như minh họa UNKNOWN: giải thích cơ chế chống trùng; chuyển kịch bản UNKNOWN/ảnh HELD đã diễn tập |
| Ra UNKNOWN ngoài dự kiến | **Không đặt lại.** Đọc thông điệp trên màn, giải thích đây là hành vi an toàn đúng thiết kế | Biến thành bước 8 luôn; muốn HELD thì bắt đầu đơn mới từ tìm chuyến (chỉ khi đã rõ đơn cũ không còn treo) |
| Modal đổi giá không kích hoạt được | Không cố hack URL/tham số trước mặt sếp | Mô tả bằng ảnh chụp diễn tập + tiêu chí mục 2.6; ghi vào việc cần kiểm chứng sau demo |
| Layout vỡ trên máy chiếu (1280) | Zoom trình duyệt 90%/80% hoặc thu cửa sổ; thử điện thoại | Demo chính trên điện thoại 390px (mobile-first là điểm mạnh), desktop xem ảnh chụp |
| Mạng phòng họp chập chờn | Chuyển hotspot điện thoại đã chuẩn bị; giảm thao tác tải lại | Ảnh chụp/video quay màn hình diễn tập phát offline |
| Cần reset dữ liệu giữa các lượt | Ưu tiên: tìm chuyến mới/đơn mới, không xóa DB trước mặt sếp. Reset cứng (ngoài giờ demo): `docker compose down -v` rồi `docker compose up --build -d` theo README (mất dữ liệu demo) | Nếu chưa reset được: dùng ngày/khách khác để tạo đơn mới, đơn cũ để nguyên làm bằng chứng reload |

Chuẩn bị dự phòng trước 9h: ảnh chụp 360/390/1280 các bước 1/3/5/7/8 lưu offline trên laptop + điện thoại; video quay màn hình 1 lượt trọn vẹn (nếu kịp); URL demo + lệnh `docker compose logs -f api worker` ghi sẵn; người trực kỹ thuật (không phải người trình bày) theo dõi log.

## 6. Phần phải chờ FE merge mới kiểm chứng thật

Trên scaffold `54ed782` chỉ kiểm được: trang chủ scaffold mở được, tên thương hiệu/tagline/tuyến mẫu từ SystemConfig (kể cả fallback khi API lỗi). **Chưa** kết luận được bất cứ mục nào sau đây cho tới khi `dev2-fe` (và BE fake tương ứng) merge vào `main`, build Docker chạy ở :3000:

1. Toàn bộ mục 2.2–2.7 (tìm/kết quả/gói giá/form/modal đổi giá/HELD/UNKNOWN) trên trình duyệt thật ở 360/390/1280 — gồm tràn ngang, sticky bar, vùng chạm, drawer Ant Design + Tailwind.
2. Tương phản thực tế trên UI (mục 3.1 mới tính từ token): đặc biệt giá accent, nút accent, cảnh báo warning, trạng thái chọn, focus ring.
3. Bàn phím/focus trap/aria-live/label lỗi (3.2–3.3) và screen reader thật.
4. Cách kích hoạt kịch bản đổi giá + UNKNOWN trong fake provider (cần dev1/dev2 xác nhận cơ chế: dữ liệu mẫu, cờ, hay thao tác đặc biệt) — chưa rõ thì bước 7/8 chưa diễn tập được.
5. Diễn tập trọn vẹn mục 4 trên company server/mạng phòng họp + ảnh chụp bằng chứng; thời gian tải trang và độ ổn định PENDING→HELD.
6. Thiết bị thật (Android/iOS): chạm, bàn phím ảo che form/sticky bar, Safari iOS tự zoom input, đếm ngược hạn giữ khi khóa màn hình/mở lại.

Thứ tự chạy khi FE merge: (a) smoke 1280 bước 0–6 → (b) 360/390 mục 2 → (c) a11y mục 3 → (d) diễn tập đủ 10 bước + chụp ảnh dự phòng → (e) comment kết quả thật vào #77, lỗi nào chặn demo thì báo PM/Nguyen ngay kèm bước tái hiện, không tự sửa ngoài phạm vi qa5.

## 7. Rủi ro demo còn lại (qa5 ghi nhận)

- **FE chưa merge** là rủi ro lớn nhất: mọi tiêu chí mobile/a11y chưa có bằng chứng thật; merge muộn tối 2026-12-10 thì thời gian diễn tập + sửa lỗi co lại.
- **Accent/warning tương phản yếu** (3.03/3.64:1): giá tổng và cảnh báo đổi giá là điểm sếp nhìn đầu tiên; nếu FE dùng chữ nhỏ màu accent/warning sẽ vừa khó đọc trên máy chiếu vừa không đạt AA.
- **Máy chiếu phòng họp** thường nhạt màu + độ phân giải thấp: kiểm ở 1280 với độ sáng thật, tránh chữ phụ nhỏ/màu nhạt cho thông tin quan trọng.
- **UNKNOWN/price-change** là hai bước dễ gây hiểu lầm nhất (tưởng lỗi hệ thống): người trình bày phải thuộc lời giải thích "không đặt lại" và "xác nhận giá mới" trước giờ demo.
- Chưa rõ cơ chế kích hoạt price-change/UNKNOWN và dữ liệu mẫu cố định (ngày/chuyến còn chỗ) — cần chốt với dev1/dev2 trước diễn tập, tránh demo phụ thuộc may rủi dữ liệu.
