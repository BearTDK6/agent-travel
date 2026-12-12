# OTA-075 — Quyết định pilot và hậu kiểm

## Biên bản chốt

**KHUYẾN NGHỊ PILOT v1.0 theo ủy quyền PO** — PM (Muse) chốt ngày
2026-12-12 theo toàn quyền quyết định Nguyen trao ngày 2026-12-10 và
chỉ đạo "hoàn thiện theo plan" ngày 2026-12-12. Đây **không phải chữ
ký duyệt trực tiếp của PO**; Nguyen có thể hủy hoặc thay đổi bất kỳ
mục nào, thay đổi ghi vào tài liệu này kèm ngày và người duyệt.

**Quyết định:** duyệt **pilot nội bộ có giới hạn** trên dữ liệu
fake/mock theo phạm vi dưới đây. **Chưa duyệt pilot bán thật**:
chốt tài liệu này **không mở quyền đặt vé thật, thu tiền thật hay
xuất vé thật** — capability guard OTA-045 vẫn mặc định `disabled`
(ép `payment=false`, `ticketing=false`) cho tới khi mọi cổng
external ở mục 6 đạt và Nguyen duyệt mở bán thật riêng.

Dependency đã đạt nghiệm thu: OTA-063 (nghiệm thu thu/hoàn fake),
OTA-073 (UAT bán vé + diễn tập dừng), OTA-074 (triển khai theo cờ +
diễn tập khôi phục) đều đã đóng kèm bằng chứng QA.

## 1. Phạm vi pilot được duyệt

Chỉ mở theo phạm vi đã duyệt ở OTA-001, không tự mở rộng:

| Hạng mục | Pilot nội bộ (được duyệt) | Chưa mở |
|---|---|---|
| Tuyến | HAN→SGN một chiều; HAN↔DAD khứ hồi (tuyến nổi bật SystemConfig) | Tuyến quốc tế; khứ hồi thật chờ UAT #98 |
| Hãng / sân bay | 5 hãng VN, VJ, QH, VU, BL; 22 sân bay catalog đang khai thác | SQH (`active=false`), mã ngoài catalog |
| Loại khách | ADT, CHD, INF qua `passengerTypesEnabled` | Khách đoàn/đặc biệt |
| Nguồn | FakeFlightProvider; Airdata dev chỉ search/metadata | Book/issue thật qua BGT/Airdata (#3 còn mở) |
| Tiền | Cổng giả, hoàn ghi nhận `recordedOnly:true` | Thu tiền thật, xuất vé thật, hóa đơn thật |

Thương hiệu, phí hiển thị, tuyến nổi bật và kênh hỗ trợ lấy từ
SystemConfig qua `GET /api/v1/system-config` (mặc định "Muse
Travel"). Không hard-code thương hiệu/phí/kênh hỗ trợ.

## 2. Trần số đơn và tăng lưu lượng

Trần mặc định pilot nội bộ (Nguyen thay đổi được trước khi mở):

| Giai đoạn | Trần | Điều kiện lên giai đoạn |
|---|---|---|
| P0 — làm quen | 10 đơn đầu tiên, đối soát **từng đơn** | 10/10 đơn đối soát khớp, không ca mở quá SLA |
| P1 — giới hạn | Tối đa 20 đơn/ngày | 3 ngày liên tiếp đối soát khớp toàn bộ |
| P2 — mở rộng nội bộ | Tối đa 50 đơn/ngày | Hậu kiểm P1 đạt (mục 7), Nguyen duyệt tăng trần |

- **Đối soát từng đơn trước khi tăng lưu lượng:** mỗi đơn pilot có
  một dòng đối soát mẫu `REC-*` (OTA-065) — trạng thái đơn, số tiền
  snapshot, trạng thái thanh toán/hoàn, chủ xử lý theo vai trò;
  chênh lệch chưa kết luận thì **không đóng kỳ, không tăng trần**.
- Chạm trần ngày thì tắt nhận đơn mới bằng cờ `hold=false`
  (OTA-073/074): đơn cũ vẫn tra cứu/đối soát/hoàn được, khách thấy
  thông báo tạm ngừng nhận đơn, không mất đơn đang xử lý.
- Trần là mặc định vận hành pilot nội bộ, không phải cam kết năng
  lực hệ thống; số thật chốt lại sau hậu kiểm P0/P1.

## 3. Lịch trực

- Giờ hỗ trợ mặc định **08:00–22:00** hằng ngày, SLA theo OTA-038:
  nhận ca ≤15 phút, liên hệ khách ≤30 phút, cập nhật ≤2 giờ, kết
  luận trong ngày làm việc.
- Trực theo **vai trò**, không bịa người/số trực: `support` nhận ca
  và liên hệ khách, `support_lead` duyệt tiền/hoàn và chốt đối
  soát, PM điều phối sự cố, PO (Nguyen) quyết định dừng/mở rộng.
- Kênh hỗ trợ hiển thị lấy từ SystemConfig; roster người thật + số
  trực thật phải điền trước pilot bán thật (mục 6), pilot nội bộ
  dùng kênh nội bộ của đội.

## 4. Tiêu chí dừng pilot

Dừng nhận đơn mới ngay (không chờ hết ca) khi có bất kỳ dấu hiệu:

1. Trùng Book/PNR, hoặc đơn `UNKNOWN` quá SLA đối soát OTA-038.
2. Lệch giá/số tiền giữa snapshot, cổng thanh toán và đối soát mà
   chưa rõ nguyên nhân; IPN không khớp giao dịch.
3. Worker/outbox cảnh báo `WORKER_DOWN` hoặc tuổi hàng đợi vượt
   ngưỡng OTA-039 mà không tự hồi phục trong ca.
4. Lỗi hiển thị giá/hạn giữ chỗ sai cho khách, hoặc rò rỉ dữ liệu
   khách/PNR trong log, màn hình hay biên bản.
5. Bất kỳ lần gọi book/issue/thu tiền thật ngoài phạm vi fake/mock.

Thứ tự tắt khi sự cố theo OTA-074: `payment` → `ticketing` →
`hold`; giao dịch cũ vẫn xử lý (reuse phiên `OPEN`, IPN, đối soát,
hoàn, tra cứu). Chỉ mở lại khi nguyên nhân đã rõ, có biên bản sự cố
và PM/PO duyệt mở lại; mở lại bắt đầu từ trần P0.

## 5. Biên bản cuối ca

Mỗi ca pilot ghi một biên bản đã loại dữ liệu nhạy cảm (không tên
khách, không liên hệ, không PNR/OTP, không số thẻ/tài khoản):

| Trường | Nội dung |
|---|---|
| Ca / ngày / vai trò trực | Khung giờ, vai trò support/support_lead |
| Đơn trong ca | Số đơn theo trạng thái (HELD/EXPIRED/UNKNOWN/…) |
| Đối soát | Số dòng `REC-*` khớp / chênh lệch chưa kết luận |
| Ca hỗ trợ | Số ca mở/đóng, ca quá SLA, lý do theo mã |
| Sự cố / dừng pilot | Có/không, tiêu chí dừng mục 4 nào, cờ đã tắt |
| Bàn giao | Việc tồn cho ca sau + chủ xử lý theo vai trò |

Biên bản lưu cùng tài liệu vận hành của đội; số liệu tổng hợp đưa
vào hậu kiểm mục 7.

## 6. Cổng external trước pilot bán thật (chưa đạt)

- OTA-002 (#3): quyền book/issue + sandbox/UAT BGT/Airdata được xác
  nhận bằng văn bản; chạy lại nghiệm thu OTA-050 trên sandbox thật.
- #98: UAT khứ hồi đối chiếu vòng đời PNR qua Retrieve đạt.
- Cổng thanh toán thật + pháp nhân thu tiền/xuất hóa đơn + hóa đơn
  điện tử: có hợp đồng/sandbox, chạy lại nghiệm thu OTA-063 trên
  sandbox; điền pháp nhân/kênh thật vào SystemConfig.
- Danh mục sân bay/hãng có nguồn được phép dùng (docs/catalog.md).
- `docker compose up` thật trên company server + trình duyệt thật
  kiểm chứng (chưa chứng minh trên VM đội agent).
- Roster người trực + kênh hỗ trợ thật điền đủ; Nguyen duyệt mở
  bán thật và xét bật `PAYMENT_TICKETING_CAPABILITY=verified`.

Thiếu bất kỳ cổng nào thì pilot giữ ở nội bộ fake/mock, không tự
bịa để đạt 100% bán thật.

## 7. Hậu kiểm sau pilot

- Sau P0 và mỗi tuần pilot: PM tổng hợp biên bản cuối ca + đối soát
  `REC-*`, báo Nguyen: đơn theo trạng thái, chênh lệch, ca quá SLA,
  sự cố/dừng pilot, đề xuất giữ nguyên/tăng trần/dừng.
- Tăng trần chỉ khi đối soát từng đơn khớp toàn bộ kỳ trước và
  không ca mở quá SLA; ngược lại giữ trần hoặc quay về P0.
- Kết thúc pilot: biên bản tổng kết kèm bằng chứng đã loại dữ liệu
  nhạy cảm; quyết định mở rộng, kéo dài hay dừng pilot do Nguyen
  duyệt, ghi vào tài liệu này kèm ngày.
