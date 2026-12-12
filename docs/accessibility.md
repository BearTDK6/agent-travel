# OTA-048 — Hoàn thiện trải nghiệm lỗi và tiếp cận (biên bản rà soát)

Phạm vi: FE (`apps/web`) — mobile, bàn phím, thông báo trạng thái,
quay lại đơn. Dependency OTA-035/043/044 đã đóng. Dữ liệu trong biên
bản này là dữ liệu giả; không PII/PNR/OTP thật.

## Điều kiện nghiệm thu

1. **Mọi trạng thái đều có hướng tiếp theo và không làm mất mã đơn.**
2. Đính kèm bằng chứng kiểm thử/biên bản đã loại dữ liệu nhạy cảm
   (file này + `apps/web/test/accessibility.test.ts`).

## Rà soát và sửa (lỗ hổng → cách xử lý)

| # | Lỗ hổng thấy khi đọc code | Xử lý |
|---|---|---|
| 1 | Modal đổi giá: Tab thoát ra nền, Esc không đóng, đóng xong focus rơi về `body` | Focus vào nút an toàn khi mở, Tab vòng trong modal, Esc = quay lại chọn chuyến khác, trả focus về phần tử mở modal; `aria-describedby` |
| 2 | Ô chọn sân bay: chỉ chuột, nhãn không gắn `htmlFor`, không ngữ nghĩa combobox | `role=combobox/listbox/option`, `aria-expanded/controls/activedescendant`, phím ↑/↓/Enter/Esc, nhãn gắn đúng input |
| 3 | Đếm ngược quyền tra cứu (OTA-046) nằm trong `aria-live` → trình đọc màn hình đọc lại mỗi giây; banner đơn (OTA-035) đọc lại toàn bộ mỗi lần poll; đếm ngược hạn báo giá ở màn rà soát cũng vậy (QA #109) | Chỉ thông báo nhãn trạng thái + bước tiếp theo một lần qua vùng `role=status` ẩn; mọi đếm ngược mỗi giây nằm ngoài live region |
| 4 | Màn đơn lỗi tải: chỉ hiện lỗi, mất mã đơn; đang tải cũng không hiện mã | Hiện mã trên đường dẫn ở cả hai trạng thái, bước tiếp theo (tải lại chỉ đọc, liên hệ hỗ trợ kèm mã, không đặt lại) |
| 5 | Banner PARTIAL khi chặn thanh toán (OTA-043/044, không thiếu xác nhận) hiện “còn thiếu: .” rỗng | Phân biệt thiếu xác nhận vs giờ bay đổi/chênh giá/chặn thanh toán |
| 6 | Màn tra cứu: API không gửi `nextStep` thì không có hướng tiếp theo; trạng thái lạ không có nhãn tiếng Việt | `orderStatusGuidance` (logic.ts): mọi trạng thái — kể cả lạ, PARTIAL, HELD bị chặn — có nhãn + bước tiếp theo không rỗng; wording BE thắng khi có; `mayPay` chỉ khi HELD xác nhận đầy đủ, không bị chặn |
| 7 | Đổi màn SPA: focus ở lại nút đã bị gỡ | Skip-link tới nội dung chính; focus chuyển vào `<main>` khi đổi màn (không phải lần đầu) |
| 8 | Tra cứu: lỗi trường không đưa focus tới trường sai | Focus trường lỗi đầu tiên (mã/liên hệ/OTP) |
| 9 | Mobile: header chật (brand + nhãn hỗ trợ nowrap + 2 nút), chip/nút so sánh 40px, nút hành động tràn | Header wrap, nhãn hỗ trợ xuống dòng riêng ≤640px, vùng chạm ≥44px, nút hành động xếp dọc full-width, `order-facts` 1 cột, modal cuộn trong `100dvh`, `:focus-visible` 3px |

Giữ nguyên các quyết định trước: mã đơn trên đường dẫn mở lại đúng đơn
sau reload và không gửi thêm Book (OTA-035); grant/OTP tra cứu chỉ ở
bộ nhớ, không vào URL/storage (OTA-046); FE không tự quyết giá/hạn.

## Kiểm chứng

- `apps/web/test/accessibility.test.ts`: guidance cho mọi trạng thái
  (gồm trạng thái lạ/rỗng), `mayPay`/`doNotRebook`, wording BE thắng,
  tra cứu không có `holdCode`, và các affordance bàn phím/mobile trong
  source đã ship.
- Lint/typecheck/test/build toàn repo: kết quả thật ghi ở comment
  issue #49 và issue [QA] tương ứng.
- Chưa chứng minh: trình đọc màn hình thật (NVDA/VoiceOver) và thiết
  bị mobile thật — cần QA thủ công khi có máy; bản demo vẫn là dữ
  liệu giả, không thu tiền/đặt vé thật.
