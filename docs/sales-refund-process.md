# OTA-051 — Quy trình bán và hoàn tiền (bản chốt v1.0, theo ủy quyền PO)

> **Trạng thái:** BẢN CHỐT v1.0 theo ủy quyền PO (xem "Biên bản chốt"
> dưới đây). Quy trình này chốt cách vận hành bán/hoàn cho demo/pilot
> với dữ liệu giả lập, dựa trên hành vi hệ thống đã chạy trên `main`
> (OTA-038 quy trình ngoại lệ, OTA-041 thông báo, OTA-042 bàn hỗ trợ,
> OTA-045 capability guard, OTA-053→055 giao dịch/IPN/hoàn cổng giả,
> OTA-065 đối soát, OTA-073/074 diễn tập dừng). Dependency OTA-038
> (#39) và OTA-045 (#46) đã đóng. Bản chốt này **không mở thu tiền
> thật**: cổng thanh toán, đơn vị thu tiền/xuất hóa đơn và quyền xuất
> vé thật vẫn chờ đối tác (mục "Giới hạn chờ đối tác").

## Biên bản chốt (OTA-051, #52)

| Hạng mục | Nội dung |
|---|---|
| Ngày chốt | 2026-12-12 |
| Người chốt | Muse (PM), **theo ủy quyền** của Nguyen/PO |
| Căn cứ ủy quyền | Tối 2026-12-12 Nguyen giao đội "hoàn thiện theo plan" và trao toàn quyền quyết định cho dự án OTA (từ 2026-12-10), không chờ duyệt từng mục PO. Đây là quyết định theo ủy quyền đó, **không phải chữ ký duyệt trực tiếp của PO**; PO có thể thay đổi quy trình bất cứ lúc nào theo §Ai duyệt thay đổi. |
| Nội dung chốt | Đầu mối theo ca, thông báo cho khách, xử lý tiền về muộn, mẫu đối soát, quy tắc dừng nhận đơn và điều khoản hoàn dưới đây — mặc định vận hành demo/pilot khớp hành vi hệ thống đã QA. |
| Phạm vi hiệu lực | Demo/pilot với dữ liệu giả lập. Roster trực thật + giờ trực thật điền ở nơi vận hành nội bộ trước pilot (không ghi vào repo); kênh hỗ trợ thật điền vào `SystemConfig`. Không tự mở thu tiền/xuất vé thật. |

## Đầu mối theo ca (chốt theo vai trò)

Không bịa tên người hay số điện thoại trực trong repo/issue; roster
thật lưu ở nơi vận hành nội bộ. Vai trò chốt như sau, khớp vai trò
nhân viên hiện có (OTA-042) và quy trình ngoại lệ OTA-038:

| Vai trò | Trách nhiệm trong bán/hoàn |
|---|---|
| Trực chính (`support`) | Nhận ca đơn/giao dịch được gán; liên hệ khách theo kịch bản OTA-038; truy vấn kết quả thanh toán khi mất IPN và ghi nhận hoàn cho đơn mình phụ trách (`docs/payment-reconciliation.md`). |
| Trưởng ca (`support_lead`) | Chủ xử lý mọi chênh lệch tiền/cổng trong đối soát (mã `REC-*`, OTA-065); ghi nhận hoàn/truy vấn cho mọi đơn; quyết định dừng/mở lại nhận đơn theo §Dừng nhận đơn. |
| PO (Nguyen) | Duyệt ngoại lệ về tiền ngoài quy tắc đã chốt (giảm giá, hoàn phí, giữ giá cũ), thay đổi quy trình này và mọi quyết định mở thu tiền/xuất vé thật. PM được chốt thay đổi theo ủy quyền 2026-12-12, ghi biên bản. |
| PM (Muse) | Trực chính mặc định giai đoạn demo/pilot nội bộ; tổng hợp đối soát và báo cáo chênh lệch chưa xử lý. |

SLA áp dụng SLA chốt v1.0 của OTA-038 (`docs/exception-handling.md`):
giờ hỗ trợ mặc định 08:00–22:00 hằng ngày (giờ Việt Nam, chờ thay giờ
thật trước pilot), nhận ca ≤ 15 phút, liên hệ khách lần đầu ≤ 30 phút,
cập nhật ≤ 2 giờ, kết luận trong ngày làm việc. Kênh hỗ trợ hiển thị
cho khách lấy từ `SystemConfig`, không hard-code.

## Thông báo cho khách (đã duyệt theo gói nội dung OTA-013)

- Sự kiện tự động qua outbox (OTA-041, `docs/notifications.md`):
  `ORDER_HELD`, `ORDER_REJECTED`, `ORDER_EXPIRED`, nhắc hạn thanh
  toán, `PRICE_MISMATCH`, `TICKET_ISSUED` — chỉ gửi khi trạng thái đơn
  còn khớp sự kiện, không gửi trùng.
- Mọi thông báo/màn hình trước khi có vé đều nói rõ **chưa thu tiền /
  chưa có vé** ở trạng thái tương ứng (OTA-013, `docs/content-approval.md`);
  phân biệt hạn báo giá, hạn giữ chỗ và hạn thanh toán.
- Khi tiền về muộn hoặc hoàn: trực chính liên hệ khách bằng kịch bản
  OTA-038 (chỉ mã đơn + 4 ký tự cuối mã giữ để đối chiếu, không đọc
  PNR đầy đủ hay thông tin thanh toán qua kênh không xác thực), báo rõ
  kết luận và mốc cập nhật tiếp theo. Không hứa thời gian tiền hoàn về
  tài khoản khi chưa có cổng thật — chỉ báo đã ghi nhận và mốc kiểm tra.

## Tiền về muộn (người xử lý + quy tắc)

Hành vi hệ thống đã chạy (OTA-055): giao dịch hết hạn mà kết quả xác
thực là `PAID` → `LATE_PAID`, mở ca hỗ trợ chưa gán trong cùng
transaction, không đổi trạng thái đơn, không xuất vé. Quy trình chốt:

1. Trực chính nhận ca (trưởng ca nhận nếu chưa ai nhận trong SLA),
   đối chiếu số tiền/mã giao dịch cổng với snapshot phía server.
2. Liên hệ khách, đề xuất một trong hai: giữ/xuất vé lại theo quy
   trình xuất vé (chỉ khi năng lực xuất vé đã mở — hiện chưa), hoặc
   hoàn toàn bộ số đã trả. Không tự xuất vé, không tự giữ tiền.
3. Khách chọn hoàn → ghi nhận hoàn lý do `LATE_PAYMENT` kèm mã bằng
   chứng (OTA-055); khách không liên lạc được → giữ ca mở, cập nhật
   theo SLA, không đóng ca khi tiền chưa có kết luận.
4. Mọi bước ghi audit/bằng chứng đã loại dữ liệu nhạy cảm.

## Mẫu đối soát (chốt)

Đối soát chạy theo engine OTA-065 (`docs/settlement-reconciliation.md`):
mỗi dòng cổng (`PAYMENT`/`REFUND`/`FEE`) khớp với giao dịch, khoản
hoàn đã ghi, phí snapshot và chứng từ đã che của đơn. Mẫu báo cáo mỗi
kỳ đối soát (dữ liệu giả minh họa, không PII):

| Trường | Ý nghĩa |
|---|---|
| Kỳ đối soát | Ngày/khoảng thời gian của file cổng |
| Số đơn / số dòng đã kiểm | Phạm vi đối soát |
| Khớp thanh toán / hoàn / phí | Số lượng khớp từng loại |
| Tổng cổng vs tổng nội bộ | Tiền đã thu, đã hoàn, phí hai phía |
| Chênh lệch `REC-*` | Mã tham chiếu ổn định, loại, số tiền kỳ vọng/thực tế, chủ xử lý (`support_lead` cho tiền/cổng, `support` cho PNR/chứng từ), hành động tiếp theo |
| Kết luận | Kỳ sạch (0 chênh lệch) hoặc danh sách ca chưa xử lý + hạn xử lý |

Quy tắc: chênh lệch tiền chưa có kết luận thì không đóng kỳ; mã
`REC-*` trích dẫn khi khiếu nại cổng; báo cáo không chứa tên/SĐT/email
khách, PNR đầy đủ hay số chứng từ đầy đủ. Tần suất chốt mặc định:
đối soát mỗi ngày có giao dịch, trước khi mở bán ngày tiếp theo khi
bán thật. Định dạng file/import tự động chờ cổng thật (OTA-065).

## Quy tắc dừng nhận đơn (chốt)

Cơ chế đã chạy và diễn tập (OTA-073/074, `docs/release-rollback.md`):
cờ `SystemConfig.featureFlags` khóa phía máy chủ, fail-closed — chỉ
giá trị `true` tường minh mới mở:

| Cờ tắt | Hệ quả phía máy chủ |
|---|---|
| `hold=false` | Từ chối tạo đơn mới + lệnh giữ mới (`503 HOLD_NOT_ACCEPTING`); replay idempotent đơn cũ, tra cứu, IPN/đối soát/hoàn đơn cũ vẫn chạy. |
| `payment=false` | Không mở phiên thanh toán mới (`503 PAYMENT_NOT_ACCEPTING`); IPN/truy vấn/hoàn giao dịch cũ vẫn chạy. |
| `ticketing=false` | Không khởi tạo xuất vé mới (`503 TICKETING_NOT_ACCEPTING`); đơn đã thanh toán xử lý qua bàn hỗ trợ. |

Khi nào dừng (trưởng ca quyết, PO/PM được quyết theo ủy quyền):
chênh lệch đối soát tiền chưa rõ nguyên nhân, cổng/hãng lỗi diện rộng,
nghi ngờ trùng lệnh giữ/thu, hoặc ca tiền về muộn vượt khả năng trực.
Dừng ở mức hẹp nhất đủ chặn rủi ro (thanh toán trước, giữ chỗ sau).
Mở lại khi nguyên nhân đã kết luận, đối soát kỳ gần nhất sạch hoặc
chênh lệch đã có chủ xử lý, và ghi biên bản dừng/mở (thời điểm, người
quyết, lý do, phạm vi) đã loại dữ liệu nhạy cảm. Khách đang có đơn
không bị ảnh hưởng: tra cứu/thông báo/hoàn đơn cũ luôn chạy trong lúc
dừng.

## Điều khoản hoàn (chốt mặc định demo/pilot)

- Chỉ hoàn trên giao dịch đã thu (`PAID`/`LATE_PAID`); tổng hoàn lũy
  kế **không vượt số đã trả** — hệ thống chặn cứng
  (`PAYMENT_REFUND_EXCEEDS_PAID`, OTA-055). Hoàn một phần được; đủ
  100% → `REFUNDED`.
- Lý do hoàn thuộc enum đã chạy: `LATE_PAYMENT`, `CUSTOMER_REQUEST`,
  `DUPLICATE_PAYMENT`, `SERVICE_FAILURE`, `OTHER`; mọi khoản hoàn bắt
  buộc mã bằng chứng + người ghi + audit, idempotent theo
  `Idempotency-Key`.
- Phí dịch vụ hoàn theo bảng phí OTA-026 đã chốt
  (`docs/pricing-rules.md`); ngoại lệ ngoài bảng phí cần PO duyệt.
- Điều kiện gói cước (đổi/hoàn theo hãng) theo điều kiện gói khách đã
  chấp nhận lúc báo giá; chưa có fare-rules thật của đối tác thì không
  hứa mức hoàn cụ thể với khách.
- Ghi nhận hoàn trong hệ thống hiện là **chỉ ghi nhận**
  (`recordedOnly:true`), không chuyển tiền thật; lệnh hoàn thật qua
  cổng là lượt riêng có sandbox/QA khi có đối tác.

## Giới hạn chờ đối tác (không tự bịa để bán thật)

- Cổng thanh toán + hợp đồng/sandbox, đơn vị thu tiền và xuất hóa
  đơn, quyền xuất vé qua đại lý/BGT: chưa có — theo dõi OTA-002 (#3)
  và quyết định phạm vi/thu tiền OTA-001 (#2). Cho tới khi có đối tác
  và QA sandbox đạt: `featureFlags.payment/ticketing` mặc định tắt,
  capability guard OTA-045 ép tắt kể cả khi DB bật nhầm, không đặt vé
  thật, không thu tiền thật, không xuất vé thật.
- Nghiệm thu thu/hoàn (OTA-063, #64) chốt trên fake/mock theo cùng
  nguyên tắc; chạy lại trên sandbox thật trước pilot bán thật.

## Ai duyệt thay đổi

Thay đổi quy trình này (đầu mối, SLA, mẫu đối soát, quy tắc dừng, điều
khoản hoàn) do Nguyen/PO duyệt; PM được chốt theo ủy quyền 2026-12-12
kèm biên bản ghi rõ căn cứ. Thay đổi phải cập nhật tài liệu này và test
khóa nội dung `apps/api/test/sales-refund-process.test.ts` trong cùng
lượt, kèm QA độc lập.
