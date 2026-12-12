# OTA-062 — Kiểm thử xuất vé và hỗ trợ (provider giả)

Trạng thái: **QA trên provider giả đạt; chưa kiểm chứng đại lý/BGT
thật.** Chưa có hợp đồng/sandbox xuất vé (needs:external, OTA-002/
051 chưa chốt quyền) nên không xuất vé thật, không gọi BGT/Airdata
book/issue, không gửi email thật. Mọi dữ liệu kiểm thử là dữ liệu
giả; biên bản này không chứa PNR/số vé/liên hệ thật (chứng từ chỉ
dạng che `***1234`).

Bằng chứng chạy được: `apps/api/test/ticketing-qa.test.ts` (4 kịch
bản ma trận kết hợp) và case cạn retry `TICKET_ISSUED` trong
`apps/worker/test/notify.test.ts`, bổ sung cho test OTA-056/057/059
hiện có (`ticketing`, `itinerary-delivery`, `confirmation`,
`notify`).

## Ma trận mô phỏng

| Kịch bản | Kết quả ghi nhận | Phân loại phần dư/lỗi |
|---|---|---|
| Nhiều PNR (khứ hồi 2 khách, 4 chứng từ) thiếu 1 chứng từ | Attempt `UNKNOWN`, đơn giữ `HELD`, **0 thông báo `TICKET_ISSUED`**, màn khách `stage:"ticketing"` + `documents:[]` (không báo đủ vé) | Người khởi tạo thứ hai → `409`; replay cùng key → `duplicate:true`; provider không bị gọi thêm. Reconcile đủ bộ → `TICKETED` 4 chứng từ duy nhất theo khách×chặng + đúng 1 thông báo (4 chứng từ che) |
| Mất kết nối sau khi provider đã xuất (timeout-đã-xuất), nhiều PNR, reconcile đồng thời ×2 (nhân viên phụ trách + trưởng ca) | Cả hai reconcile trả cùng attempt `TICKETED` 4 chứng từ | Provider `issue` đúng 1 lần (reconcile không bao giờ issue); đúng 1 attempt, 1 event `TICKETING_TICKETED`, 1 thông báo — không phát hành trùng |
| Bộ chứng từ sai hình dạng: thiếu hẳn chiều về; trùng khách thay khách còn lại; thừa chứng từ ngoài đoàn; cùng số chứng từ hai chặng | Cả 4 biến thể: `UNKNOWN`, đơn `HELD`, 0 thông báo, màn khách không có chứng từ | Reconcile bộ đúng → `TICKETED` + đúng 1 thông báo; `issue` provider vẫn đúng 1 lần mỗi đơn |
| Email lỗi: thông báo `TICKET_ISSUED` cạn retry ở worker | Outbox `FAILED` ở lần thử tối đa, địa chỉ đích bị xoá | Worker không ghi `orders`/`ticketing_attempts`/`ticket_documents` — vé không bị huỷ/không xuất lại vì email. Phía API: đã `TICKETED` thì replay/reconcile lặp/khởi tạo mới đều dừng ở phiên bản hiện có (`duplicate`/`409`), vẫn đúng 1 thông báo |
| Hỗ trợ: nhân viên không phụ trách reconcile | `403 SUPPORT_FORBIDDEN`, audit `DENIED` (`attempted:"TICKETING_RECONCILE"`), provider không bị gọi, đơn giữ `HELD`, 0 thông báo | Trưởng ca reconcile → `TICKETED` + đúng 1 thông báo |

Kết luận nghiệm thu (phần provider giả): không phát hành trùng
trong mọi đường lặp/đồng thời/mất kết nối/email lỗi; không thông
báo đủ vé khi thiếu bất kỳ khách/chặng nào — thông báo
`TICKET_ISSUED` chỉ xếp hàng đúng một lần khi bộ chứng từ xác minh
đủ cho mọi khách trên mọi chặng.

## Chưa kiểm chứng (cần đối tác thật)

- API issue/retrieve chứng từ, định dạng vé, quy tắc void/hủy và
  thời hạn đối chiếu của đại lý/BGT được chọn — phải chốt theo hợp
  đồng + sandbox (OTA-002/051) rồi chạy lại ma trận này trên
  sandbox trước khi bật xuất vé thật.
- Gửi email thật (SMTP/ESP, bounce/spam, link hết hạn trong hộp
  thư thật) chưa có nhà cung cấp; hiện chỉ provider gửi giả +
  outbox. Docker/trình duyệt thật không nằm trong phạm vi lượt QA
  này.
