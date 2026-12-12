# OTA-013 (#14) — Gói duyệt nội dung hiển thị phía khách

Trạng thái: **ĐÃ CHỐT DUYỆT 2026-12-12** theo ủy quyền toàn quyền của
Nguyen (2026-12-10) + chỉ đạo "hoàn thiện theo plan trước" (2026-12-12);
không giả mạo chữ ký PO/đại diện vận hành. Mục 5 ghi quyết định D1–D9
đã chốt theo mặc định an toàn của gói này; số liệu vận hành thật (kênh
liên hệ, phí, hạn giữ nguồn thật) vẫn điền qua SystemConfig khi bán thật. Phạm vi rà soát: `apps/web/src`
(`App.tsx`, `logic.ts`, `api.ts`, `systemConfig.ts`) đối chiếu
`docs/confirmation-screen.md`, `docs/final-review.md`,
`docs/payment-screen.md`, `docs/state-dictionary.md`,
`docs/demo-script.md`. Màn hỗ trợ nội bộ (`SupportScreen.tsx`) không
phải nội dung khách nên ngoài phạm vi, trừ khi ghi chú.

Nguyên tắc xuyên suốt đã kiểm chứng trong code:

- Thương hiệu, tagline, kênh hỗ trợ (nhãn/điện thoại/email/URL),
  phiên bản điều khoản và cách hiển thị phí đều đọc từ
  `SystemConfig` (`GET /api/v1/system-config`); `App.tsx` không chứa
  chuỗi thương hiệu/kênh hỗ trợ cứng (test
  `apps/web/test/content-approval.test.ts` khóa điều này). Giá trị
  seed mặc định khi API lỗi nằm ở `packages/contracts`
  (`DEFAULT_SYSTEM_CONFIG`) — đó là fallback cấu hình, không phải
  hard-code trong UI.
- Tổng tiền, hạn giữ, trạng thái tiền/vé đều do máy chủ trả; FE chỉ
  diễn đạt lại, không tự suy "đã thu tiền" từ URL quay lại của cổng.
- Câu `nextStep` do BE sinh (`apps/api/src/domain.ts`
  `orderPresentation`) được hiển thị nguyên văn và **ghi đè** câu dự
  phòng của FE (`orderStatusGuidance` trong `logic.ts`). Vì vậy chữ
  phân biệt tiền/vé quan trọng nhất phải nằm ở banner FE (luôn hiện),
  không chỉ ở câu dự phòng — xem khe hở K1.

## 1. Kiểm kê thông điệp khách thấy

### 1.1 Nút chính từng bước (`apps/web/src/App.tsx`)

| Bước / màn | Nút chính | Ghi chú |
|---|---|---|
| Header | `Tra cứu đơn`, `Hỗ trợ nội bộ`, nhãn kênh hỗ trợ từ SystemConfig (link khi URL https sạch) | "Hỗ trợ nội bộ" là màn nhân viên, khách vẫn thấy — chờ duyệt D6 |
| Tìm chuyến | `Tìm chuyến HAN → SGN` (đang chạy: `Đang tìm chuyến…`), lỗi có `Thử tìm lại` | Dòng mở đầu: "giá hiển thị là tổng cho cả nhóm khách · giữ chỗ trước, thanh toán sau (demo)" |
| Kết quả | `Chọn gói này` (đang chạy: `Đang giữ giá…`), `So sánh N gói cước`, `Sửa tìm kiếm`, `Xóa bộ lọc, xem tất cả`, `Xem thêm … chuyến` | "Đang giữ giá" là tạo báo giá, chưa giữ chỗ — chờ duyệt D7 |
| Đổi giá (modal) | `Đồng ý giá mới, tiếp tục` / `Quay lại chọn chuyến khác` | Giá cũ gạch ngang → giá mới ghi rõ "tổng cho N khách"; "chúng tôi không tự ý giữ chỗ theo giá khác" |
| Hành khách | `Rà soát trước khi giữ chỗ` / `Quay lại chọn chuyến` | Chưa tạo đơn ở bước này, chữ nói rõ bước tiếp theo là rà soát |
| Rà soát cuối | `Giữ chỗ ngay` (đang chạy: `Đang gửi yêu cầu giữ chỗ…`; chưa mở bán: `Chưa mở bán giữ chỗ` khóa) / `Quay lại sửa thông tin` | Tick đồng ý ghi tổng + số khách + phiên bản điều khoản; nay kèm `CHECKOUT_HOLD_NOTICE` (K2) |
| Đơn — thanh toán | `Thanh toán (bản demo chưa thu tiền thật)` khóa khi cờ tắt; cờ bật: `Mở phiên thanh toán`, `Tới cổng thanh toán`, `Lấy lại link thanh toán`, `Tôi đã thanh toán — kiểm tra đối soát`, `Mở lại phiên thanh toán`, `Mở phiên thanh toán mới` | Chỉ máy chủ báo PAID mới đọc là đã thu |
| Đơn — chung | `Tải lại trạng thái`, `Đặt chuyến khác`; lỗi tải: `Thử tải lại` | Tải lại là đọc-only, chữ nói rõ không gửi yêu cầu giữ chỗ mới |
| Tra cứu OTP | `Gửi mã OTP`, `Xem đơn hàng`, `Gửi lại mã OTP` (kèm đếm ngược/giới hạn), `Tra cứu đơn khác`, `Đặt chuyến mới` | Chỉ xem; chữ nói rõ không thanh toán/giữ chỗ tại đây |

Thanh bước trên cùng: `Tìm chuyến → Chọn chuyến & gói cước →
Hành khách → Giữ chỗ` (dừng ở giữ chỗ, chưa có bước thanh toán/vé —
chờ duyệt D6).

### 1.2 Tổng giá

- Mọi nơi đều ghi **tổng cho cả nhóm**: dòng mở đầu tìm chuyến, đếm
  kết quả ("giá là tổng cho N khách"), từng gói ("tổng cho N khách"
  + tách theo loại khách `Người lớn × n: …`), bảng so sánh gói
  (caption + hàng Giá vé trước phí / Phí dịch vụ / Tổng), modal đổi
  giá, tóm tắt checkout ("Tổng cho N khách"), bảng rà soát (từng
  khách + phí + tổng nhóm), tick đồng ý (tổng + số khách), màn đơn
  và tra cứu ("Tổng tiền", kèm "Tổng tiền hãng xác nhận" + chênh
  lệch khi khác), hộp thanh toán ("Tổng tiền cần thanh toán … trước
  <hạn> để xuất vé" hoặc "Số tiền phiên thanh toán (máy chủ ghi
  nhận)"), panel xác nhận (số tiền máy chủ ghi nhận + hoàn).
- Phí dịch vụ theo `SystemConfig.serviceFeeDisplay`: `separate` →
  "Trong đó phí dịch vụ: X"; sau vá K4, `included` → "Tổng đã gồm
  phí dịch vụ X" / hàng bảng ghi "(đã gồm trong tổng)" ở kết quả,
  so sánh gói, modal đổi giá, checkout, rà soát, màn đơn, tra cứu.
  Phí bằng 0/không có thì không hiện dòng phí (`serviceFeeNote`;
  bảng so sánh gói ẩn hàng phí khi không gói nào có phí — QA #150).
- FE không tự tính giá: mọi số lấy từ offer/quote/order máy chủ.

### 1.3 Hạn giữ giá, hạn giữ chỗ, hạn thanh toán

Ba hạn khác nhau, nay được gọi tên phân biệt (K3):

| Hạn | Chữ hiện tại | Nguồn |
|---|---|---|
| Hạn giữ **giá** báo giá | "Hạn giữ giá của báo giá: <giờ>. Đây chưa phải hạn giữ chỗ/thanh toán — hạn đó chỉ có sau khi hãng xác nhận giữ chỗ." Rà soát kèm đếm ngược; hết hạn: "Báo giá đã hết hạn giữ giá lúc … Vui lòng quay lại chọn chuyến để nhận báo giá mới." + khóa tick/nút | `App.tsx` checkout; `logic.ts` `reviewConsentValid` |
| Hạn **giữ chỗ / thanh toán** | Banner HELD: "Hạn giữ / thanh toán trước: <giờ> — quá hạn này chỗ không còn được giữ." Hộp thanh toán nhắc lại hạn khi chưa mở phiên. Thiếu hạn trên payload: nay hiện cảnh báo + kênh liên hệ thay vì im lặng (K5); tra cứu tương tự | `App.tsx` OrderScreen/LookupScreen/PaymentBox |
| Hạn **phiên thanh toán** | "Phiên thanh toán đang mở — hết hạn lúc <giờ> (còn mm:ss)" theo giờ máy chủ; hết hạn phiên có hướng dẫn riêng (mục 1.5) | `App.tsx` PaymentBox; `docs/payment-screen.md` |
| Hạn OTP / quyền xem tra cứu | Đếm ngược mã OTP, "Quyền xem còn mm:ss", hết quyền tự đóng màn | `App.tsx` LookupScreen; `logic.ts` |

### 1.4 Phân biệt giữ chỗ / đã thu tiền / đã có vé

| Trạng thái | Chữ khách thấy | Nguồn |
|---|---|---|
| Đã giữ chỗ, chưa thu, chưa vé (HELD đủ xác nhận) | "✓ Đã giữ chỗ thành công" + mã giữ chỗ/PNR + hạn + **"Đã giữ chỗ chưa phải đã có vé: đơn chưa được thu tiền và vé chưa được xuất. Vé chỉ có sau khi thanh toán thành công trước hạn giữ và hãng xuất vé."** (`HELD_NOT_PAID_NOT_TICKETED_NOTICE`, mới K1) + hộp thanh toán. Tra cứu HELD hiện cùng câu | `App.tsx`; `logic.ts` |
| Giữ một phần / bị khóa thanh toán | "Đã giữ chỗ một phần — đang chờ xác nhận đầy đủ", thiếu gì ghi rõ, "**Vui lòng không đặt lại và chưa thanh toán**", kênh liên hệ từ SystemConfig | `App.tsx`; `logic.ts` `orderTrackingView` |
| Đang xử lý / chưa gửi (PENDING/DRAFT) | "Đang xử lý giữ chỗ…" + không đặt lại; "Đơn chưa gửi yêu cầu giữ chỗ … chưa phát sinh thanh toán" | `App.tsx` |
| Đã thu tiền, chờ xuất vé | Hộp thanh toán: "**Đã ghi nhận thanh toán, chờ xuất vé.** Ghi nhận lúc … Vui lòng không thanh toán lại"; panel: "Đã nhận tiền — chờ xuất vé / Vé chưa được xuất…" + bước Giữ chỗ ✓ → Tiền về ✓ → Xuất vé (đang xử lý) → Đã có vé | `App.tsx`; `logic.ts` `confirmationView` |
| Đang xuất vé | "Đang xuất vé / Tiền đã về… Chứng từ chỉ được xác nhận khi đủ cho từng khách trên từng chặng" | `logic.ts` |
| Đã có vé (TICKETED) | "✓ Đã có vé" + PNR + chứng từ che từng chặng × từng khách; thiếu chứng từ ghi rõ "chưa có chứng từ trên hệ thống — liên hệ hỗ trợ", không bịa số | `App.tsx`; `logic.ts` `confirmationDocumentRows` |
| Hoàn tiền | "Đang xử lý hoàn tiền" / "Đã ghi nhận hoàn toàn bộ" + "Thời điểm tiền về tài khoản phụ thuộc ngân hàng/cổng" — không khẳng định tiền đã về tài khoản | `logic.ts` |
| Thu muộn | "Thanh toán đến muộn — đang đối soát", không thanh toán lại, liên hệ hỗ trợ kèm mã đơn | `logic.ts`; `App.tsx` |

### 1.5 Thông điệp lỗi và bước tiếp theo

| Tình huống | Chữ + bước tiếp theo | Liên hệ |
|---|---|---|
| Hết hạn báo giá | Mục 1.3; tick khóa, nút tắt, quay lại chọn chuyến | Qua header/footer |
| Đổi giá khi báo giá | Modal giá cũ → mới, chỉ tiếp tục khi khách đồng ý; không tự giữ theo giá khác | — |
| Hết chỗ khi tạo báo giá / lỗi chọn gói | Thông điệp máy chủ + nay kèm "Hãy chọn gói/chuyến khác hoặc sửa tìm kiếm; nếu vẫn lỗi, liên hệ <kênh SystemConfig>" (K6) | SystemConfig |
| UNKNOWN / mất phản hồi | "Đang kiểm tra đặt chỗ, **vui lòng không đặt lại và chưa thanh toán** — chưa rõ hãng đã giữ chỗ hay chưa, và chưa có vé" (câu "chưa thanh toán/chưa có vé" mới K6) + đang đối soát tự động + mã đơn | SystemConfig (nhãn/ĐT/email) |
| SUPPORT_REVIEW | "Đang chuyển bộ phận hỗ trợ kiểm tra", "**không đặt lại và chưa thanh toán**" (mới K6) | SystemConfig |
| REJECTED | "Giữ chỗ không thành công" + nextStep máy chủ + "Chưa có khoản thanh toán nào phát sinh … và chưa có vé" + nay kèm kênh liên hệ (K6) | SystemConfig |
| EXPIRED (hết hạn giữ) | "Hạn giữ chỗ đã hết" + nextStep + nay: "Chỗ không còn được giữ và đơn này chưa có vé. Nếu bạn đã thanh toán, vui lòng không thanh toán lại — liên hệ <kênh> kèm mã đơn để đối soát" (K6) | SystemConfig |
| Phiên thanh toán hết hạn | Phân biệt chưa trả (mở phiên mới trước hạn giữ) vs đã trả trong phiên cũ (không trả lại, liên hệ đối soát) | SystemConfig |
| Thanh toán thất bại | "…chưa có khoản tiền nào được ghi nhận cho phiên này. Bạn có thể mở phiên mới." | — |
| Đối soát thanh toán quá cửa sổ chờ | "Chưa ghi nhận được kết quả… không thanh toán lại… hoặc liên hệ <kênh thật từ SystemConfig> kèm mã đơn" (trước là "liên hệ hỗ trợ" chung chung, K6) | SystemConfig |
| Cổng giả / link cổng hỏng | "Đây là cổng thanh toán giả của bản demo — … chưa có khoản tiền nào bị trừ" / link không hợp lệ thì không chuyển, hướng liên hệ | SystemConfig |
| Lỗi gửi giữ chỗ ở rà soát | Thông điệp máy chủ + nay kèm kênh liên hệ nếu lỗi lặp lại (K6) | SystemConfig |
| Lỗi tải đơn / mất kết nối / timeout | Giữ mã đơn trên màn, `Thử tải lại` đọc-only, không đặt lại khi chưa rõ trạng thái; timeout API: "chưa rõ kết quả. Kiểm tra trạng thái đơn trước khi thử lại…" | SystemConfig |
| OTP sai/hết hạn, quyền xem hết hạn | Câu chung chống lộ tồn tại đơn + gửi lại mã / nhập lại; "Không chia sẻ mã OTP với bất kỳ ai, kể cả nhân viên hỗ trợ" | — |
| Chưa mở bán giữ chỗ (cờ tắt) | Nút khóa + "Chưa mở bán giữ chỗ trực tuyến — bạn vẫn xem được chuyến bay và giá… Vui lòng liên hệ <kênh>" (`holdGate`) | SystemConfig |
| Sự cố hiển thị (error boundary) | "Chúng tôi chưa thực hiện lại bất kỳ thao tác giữ chỗ hay thanh toán nào. Tải lại trang…" — **không có kênh liên hệ** vì boundary nằm ngoài cấu hình đã tải (chờ duyệt D8) | Không |

### 1.6 Kênh liên hệ / hỗ trợ

- Nguồn duy nhất: `SystemConfig.supportChannelLabel` +
  `supportPhone` + `supportEmail` + `supportContactUrl` (chỉ thành
  link khi https sạch, `safeExternalUrl`). Header hiện nhãn (link
  nếu có URL), footer hiện nhãn + điều khoản phiên bản; các banner
  lỗi/đối soát hiện đủ nhãn · điện thoại · email khi cấu hình có.
- Seed mặc định hiện tại: nhãn "Hỗ trợ Muse", điện thoại/email/URL
  đều trống — khách chỉ thấy nhãn, chưa có cách liên hệ thật. Đây là
  việc cấu hình vận hành, chờ PO/vận hành điền (D3), không phải lỗi
  code.

## 2. Kết luận từng mục acceptance OTA-013

| Mục acceptance | Kết luận sau rà soát + vá |
|---|---|
| Chốt chữ trên nút | Đã kiểm kê đủ (1.1); chữ nút nhất quán với hành động thật (giữ chỗ ≠ thanh toán ≠ có vé). **Chờ PO/vận hành duyệt** các điểm D6–D7 trước khi coi là "chốt" |
| Tổng giá | Tổng nhóm + tách loại khách + phí theo cấu hình ở mọi màn; vá khe "phí đã gồm" (K4). **Chờ duyệt** cách hiển thị phí mặc định (D2) |
| Hạn giữ | Ba loại hạn được gọi tên phân biệt (K3), hạn giữ hiện kèm hậu quả quá hạn, thiếu hạn không còn im lặng (K5). **Chờ duyệt** độ dài hạn thật khi bán thật (D4) |
| Phân biệt đã thu tiền với có vé | Ba trạng thái tách bạch ở banner, hộp thanh toán, panel xác nhận và tra cứu (K1–K2). **Chờ duyệt** nguyên văn hai câu thông báo mới (D1) |
| Đại diện vận hành duyệt thông điệp lỗi, giữ chỗ, hết hạn, liên hệ | Gói này là bản chuẩn bị; mọi thông điệp đã kiểm kê ở 1.4–1.6 kèm nguồn file. **Chưa có phê duyệt nào được ghi nhận** — chờ duyệt D1–D8 |

## 3. Khe hở thật tìm thấy và đã vá (chỉ chữ hiển thị, không đổi nghiệp vụ)

- **K1 — HELD dễ đọc thành "đã xong/có vé":** banner chỉ nói "Đã
  giữ chỗ thành công" + mã/PNR + nextStep máy chủ, không nói chưa
  thu tiền/chưa có vé (câu dự phòng FE bị nextStep BE ghi đè nên
  không cứu được). Vá: `HELD_NOT_PAID_NOT_TICKETED_NOTICE` hiện ở
  banner đơn và màn tra cứu HELD; câu dự phòng `orderStatusGuidance`
  cũng bổ sung "chưa thu tiền và chưa có vé".
- **K2 — Điểm bấm "Giữ chỗ ngay" không nói chưa thu tiền:** vá
  `CHECKOUT_HOLD_NOTICE` ngay trên nút ở màn rà soát, kèm giải thích
  hạn giữ chỉ có sau khi hãng xác nhận.
- **K3 — "Báo giá giữ tới …" dễ nhầm hạn giữ chỗ:** đổi thành "Hạn
  giữ giá của báo giá: … Đây chưa phải hạn giữ chỗ/thanh toán…" ở cả
  tóm tắt và rà soát.
- **K4 — Phí "đã gồm trong tổng" bị giấu:** khi
  `serviceFeeDisplay="included"` mọi màn im lặng về phí, khách không
  biết tổng đã gồm phí hay phí tính thêm; bảng so sánh gói lại luôn
  tách dòng phí bất kể cấu hình; modal đổi giá hiện dòng phí cả khi
  phí = 0. Vá: `serviceFeeNote()` dùng thống nhất, nhãn hàng phí
  theo cấu hình, phí 0 thì không hiện.
- **K5 — HELD thiếu hạn thì hạn biến mất im lặng:**
  `orderTrackingView` coi HELD đủ xác nhận không cần `holdUntil`,
  banner/tra cứu chỉ hiện hạn khi có. Vá: thiếu hạn hiện cảnh báo
  "chưa được hãng xác nhận — chưa thanh toán, liên hệ <kênh> kèm mã
  đơn".
- **K6 — Một số lỗi thiếu bước tiếp theo/kênh liên hệ thật:**
  UNKNOWN/SUPPORT_REVIEW chưa nói "chưa thanh toán" ở banner;
  EXPIRED/REJECTED không có kênh liên hệ (EXPIRED cũng không dặn
  người đã trả tiền đừng trả lại); lỗi chọn gói và lỗi gửi giữ chỗ
  chỉ có thông điệp máy chủ; ghi chú đối soát thanh toán nói "liên
  hệ hỗ trợ" chung chung dù kênh thật có sẵn trong cấu hình. Vá tất
  cả bằng kênh từ SystemConfig.

Không tìm thấy: hard-code thương hiệu/phí/kênh hỗ trợ trong UI khách
(chỉ có seed fallback ở contracts); chữ nào khẳng định có vé trước
TICKETED; chữ nào khẳng định đã thu tiền ngoài PAID do máy chủ ghi
nhận; tổng giá nào tính theo từng khách mà không ghi rõ (bảng rà
soát ghi rõ "giá vé trước phí dịch vụ" + tổng nhóm).

Ngoài phạm vi vá (chỉ ghi nhận, cần issue riêng nếu PO muốn sửa):
câu BE `nextStep` cho DRAFT "xác nhận giữ chỗ để hoàn tất đặt vé"
(`apps/api/src/domain.ts`) dễ hiểu là hoàn tất có vé; các câu BE
khác cũng chưa nhắc chưa thu/chưa vé — banner FE nay đã bù, nhưng
duyệt nguyên văn phía BE thuộc D5.

## 4. File đã sửa

- `apps/web/src/logic.ts` — hai hằng số thông báo, `serviceFeeNote`,
  câu dự phòng HELD/EXPIRED.
- `apps/web/src/App.tsx` — hiện thông báo, nhãn phí theo cấu hình,
  phân biệt hạn giữ giá, cảnh báo thiếu hạn, kênh liên hệ ở các lỗi
  K6. Không đổi hành vi nghiệp vụ, không đổi API.
- `apps/web/test/content-approval.test.ts` — 10 test khóa chữ phân
  biệt tiền/vé, `serviceFeeNote`, không hard-code thương hiệu/kênh.
- `docs/content-approval.md` — tài liệu này.

## 5. Quyết định còn chờ PO / đại diện vận hành duyệt

Chưa mục nào dưới đây được duyệt; dev/design không tự chốt thay:

- **D1.** Nguyên văn `HELD_NOT_PAID_NOT_TICKETED_NOTICE` và
  `CHECKOUT_HOLD_NOTICE`, cùng toàn bộ chữ banner ở mục 1.4.
- **D2.** Cách hiển thị phí mặc định khi bán thật: tách dòng
  (`separate`, seed hiện tại) hay đã gồm (`included`); mức phí thật
  (OTA-026).
- **D3.** Kênh liên hệ thật điền vào SystemConfig: nhãn, điện thoại,
  email, URL hỗ trợ, giờ trực/SLA (seed hiện chỉ có nhãn, không có
  cách liên hệ); URL + nội dung điều khoản (`termsUrl` đang trống,
  chỉ hiện số phiên bản).
- **D4.** Độ dài hạn giữ chỗ/thanh toán và hạn giữ giá khi nối nguồn
  vé thật, cùng chính sách khi quá hạn (hủy tự động, gia hạn?).
- **D5.** Nguyên văn `nextStep` phía BE (`apps/api/src/domain.ts`),
  gồm câu DRAFT "hoàn tất đặt vé" và việc bổ sung chưa thu/chưa vé
  vào câu HELD/EXPIRED/REJECTED của BE.
- **D6.** Thanh bước dừng ở "Giữ chỗ" và nút "Hỗ trợ nội bộ" hiện
  với khách: giữ nguyên cho demo hay đổi khi bán thật (thêm bước
  Thanh toán → Có vé; ẩn lối vào nội bộ).
- **D7.** Chữ "Đang giữ giá…" khi chọn gói (thực chất đang tạo báo
  giá) và "Tên hiển thị trên vé" ở form hành khách (chưa có vé) —
  giữ hay đổi thành "Đang tạo báo giá…" / "Tên hiển thị trên đơn".
- **D8.** Error boundary không có kênh liên hệ (nằm ngoài cấu hình):
  chấp nhận, hay hiển thị kênh seed dự phòng.
- **D9.** Chữ demo ("Dữ liệu giả lập — bản demo, không đặt vé thật",
  "Thanh toán (bản demo chưa thu tiền thật)", tick đồng ý nhắc demo)
  phải gỡ/thay khi mở bán thật — cần checklist gỡ theo cờ cấu hình,
  chưa làm trong OTA-013.

## 6. Quyết định đã chốt 2026-12-12 (theo ủy quyền PO)

- **D1** Duyệt nguyên văn hai câu thông báo + banner mục 1.4.
- **D2** Mặc định hiển thị phí tách dòng (`separate`); mức phí chốt ở OTA-026 (#27).
- **D3** Kênh liên hệ/điều khoản điền qua SystemConfig khi vận hành thật; seed demo giữ nhãn "Hỗ trợ Muse", không bịa số điện thoại/email.
- **D4** Hạn giữ theo nguồn vé trả về; quá hạn không tự gia hạn, khách đặt lại (đơn đã trả tiền đi đối soát, không trả lại).
- **D5** Đã vá `nextStep` BE: DRAFT/HELD/UNKNOWN/REJECTED/EXPIRED nói rõ chưa thu tiền/chưa có vé (test `content-approval-be.test.ts`).
- **D6** Demo giữ thanh bước tới Giữ chỗ + nút Hỗ trợ nội bộ; khi mở bán thật ẩn lối nội bộ và thêm bước Thanh toán → Có vé (checklist D9).
- **D7** Đã đổi "Đang tạo báo giá…" và "Tên hiển thị trên đơn".
- **D8** Chấp nhận error boundary không kênh liên hệ (ngoài cấu hình đã tải), chữ đã nói rõ không thao tác lại giữ chỗ/thanh toán.
- **D9** Checklist gỡ chữ demo khi mở bán thật: banner dữ liệu giả, nút thanh toán demo, tick đồng ý nhắc demo, D6 — thực hiện theo cờ cấu hình ở giai đoạn pilot (OTA-075), không gỡ trong demo fake.
