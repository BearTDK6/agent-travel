# OTA-063 — Nghiệm thu quy trình thu và hoàn (fake/mock, theo ủy quyền PO)

> **Trạng thái:** BIÊN BẢN NGHIỆM THU v1.0 theo ủy quyền PO (xem
> "Biên bản chốt" dưới đây), nghiệm thu trên **cổng giả/dữ liệu giả**
> dựa trên hành vi hệ thống đã chạy trên `main`: quy trình bán/hoàn
> OTA-051, giao dịch OTA-053, IPN OTA-054, truy vấn mất IPN + tiền về
> muộn + ghi nhận hoàn OTA-055, chứng từ xuất vé OTA-056, đối soát
> OTA-065, quy trình ngoại lệ OTA-038, bàn hỗ trợ OTA-042, capability
> guard OTA-045. Dependency OTA-051 (#52) và OTA-055 đã đóng. Biên
> bản này **không mở thu tiền thật**: cổng thanh toán, đơn vị thu
> tiền/xuất hóa đơn và quyền xuất vé thật vẫn chờ đối tác (mục
> "Giới hạn chờ đối tác").

## Biên bản chốt (OTA-063, #64)

| Hạng mục | Nội dung |
|---|---|
| Ngày chốt | 2026-12-12 |
| Người chốt | Muse (PM), **theo ủy quyền** của Nguyen/PO |
| Căn cứ ủy quyền | Tối 2026-12-12 Nguyen giao đội "hoàn thiện theo plan" và trao toàn quyền quyết định cho dự án OTA (từ 2026-12-10), không chờ duyệt từng mục PO. Đây là quyết định theo ủy quyền đó, **không phải chữ ký duyệt trực tiếp của PO**; PO có thể thay đổi kết luận nghiệm thu bất cứ lúc nào theo §Ai duyệt thay đổi. |
| Nội dung chốt | Mẫu chạy thu/hoàn dưới đây đạt điều kiện nghiệm thu trên fake/mock: mỗi khoản thu truy vết được sang chứng từ đã che hoặc ca xử lý có người nhận; SLA và phân tách quyền xác nhận theo OTA-038/051/055. |
| Phạm vi hiệu lực | Demo/pilot với dữ liệu giả lập. Chạy lại toàn bộ mẫu này trên sandbox cổng thật + đơn vị thu tiền/xuất hóa đơn thật trước pilot bán thật; không tự mở thu/hoàn/xuất vé thật. |

## Mẫu chạy thu (tự động qua IPN, nhân viên qua truy vấn)

1. **Mở giao dịch (OTA-053):** số tiền lấy từ snapshot phía server
   (`amountVnd` = `totalPriceVnd` của đơn), mỗi đơn tối đa một giao
   dịch `OPEN` còn sống; đã có khoản thu ròng thì không mở/tái sử
   dụng phiên mới (chống thu trùng).
2. **Kết quả tự động (OTA-054):** chỉ IPN đã xác thực chữ ký HMAC mới
   ghi `OPEN → PAID/FAILED` đúng một lần, lặp idempotent; trình
   duyệt khách quay về (return URL) không ghi trạng thái.
3. **Mất IPN (OTA-055):** nhân viên phụ trách đơn hoặc `support_lead`
   truy vấn cổng và gửi kết quả đã ký qua
   `POST /api/v1/support/orders/:orderId/payment-reconciliation`;
   kiểm tra chữ ký/merchant/số tiền snapshot/mã gateway trùng, từ
   chối chung không ghi gì khi không đạt, xung đột sau khi đã có kết
   quả trả `409` và không lật trạng thái đã ghi.
4. **Tiền về muộn:** giao dịch hết hạn mà kết quả xác thực là `PAID`
   → `LATE_PAID`, mở ca hỗ trợ chưa gán trong cùng transaction, không
   đổi trạng thái đơn, **không tự xuất vé, không tự giữ tiền**; trực
   chính nhận ca theo SLA, trưởng ca nhận nếu chưa ai nhận.

## Mẫu chạy hoàn (nhân viên ghi nhận, có bằng chứng)

- `POST /api/v1/support/orders/:orderId/payment-refunds`, bắt buộc
  `Idempotency-Key`; chỉ giao dịch `PAID`/`LATE_PAID` thuộc đúng đơn
  mới hoàn được, tổng hoàn lũy kế **không vượt số đã trả**
  (`422 PAYMENT_REFUND_EXCEEDS_PAID`), đủ 100% → `REFUNDED`.
- Lý do thuộc enum `LATE_PAYMENT`, `CUSTOMER_REQUEST`,
  `DUPLICATE_PAYMENT`, `SERVICE_FAILURE`, `OTHER`; `evidenceRef`
  bắt buộc (mã mờ, không chứa được email/liên hệ khách), ghi
  `payment_refunds` + event `PAYMENT_REFUND_RECORDED` + audit cùng
  transaction, cùng key khác payload → `409 IDEMPOTENCY_CONFLICT`.
- Ghi nhận hoàn hiện là **chỉ ghi nhận** (`recordedOnly:true`),
  không chuyển tiền thật; lệnh hoàn thật qua cổng là lượt riêng có
  sandbox/QA khi có đối tác.

## Truy vết từng khoản thu (điều kiện nghiệm thu 1)

Mỗi khoản thu/hoàn truy vết được theo một trong hai nhánh, không có
khoản nào "lơ lửng" không chủ:

| Nhánh | Chuỗi truy vết |
|---|---|
| Có chứng từ | Giao dịch `PAID` (mã giao dịch nội bộ + `gateway_transaction_id` + số tiền snapshot + event `PAYMENT_TRANSACTION_PAID` nguồn `IPN`/`QUERY`) → đơn → chứng từ vé đã xác minh đủ cho mọi khách/chặng (OTA-056, chỉ lưu sha256 + 4 ký tự cuối, hiển thị đã che) → dòng đối soát `PAYMENT`/`FEE` khớp (OTA-065). |
| Chưa/không có chứng từ | Khoản thu vẫn gắn với đơn + giao dịch và sinh ca xử lý có người nhận: `LATE_PAID` mở ca hỗ trợ chưa gán (trực chính/trưởng ca nhận theo SLA); chênh lệch đối soát sinh mã `REC-*` ổn định với `ownerRole` (`support_lead` cho tiền/cổng, `support` cho PNR/chứng từ) và hành động tiếp theo — chênh lệch tiền chưa có kết luận thì **không đóng kỳ** đối soát. |
| Khoản hoàn | `payment_refunds` (giao dịch + đơn + số tiền + lý do + `evidenceRef` + người ghi + idempotency key) → dòng đối soát `REFUND` khớp theo `refundEvidenceRef`; hoàn vượt đã thu bị chặn cứng ở ghi nhận và bị đối soát gắn `REFUND_EXCEEDS_PAID` nếu dữ liệu cổng lệch. |

Báo cáo/bằng chứng nghiệm thu không chứa tên/SĐT/email khách, PNR
đầy đủ, số chứng từ đầy đủ hay secret; mọi ví dụ là dữ liệu giả.

## SLA và phân tách quyền (xác nhận)

- **SLA:** áp dụng SLA chốt v1.0 của OTA-038/051 — giờ hỗ trợ mặc
  định 08:00–22:00 hằng ngày (giờ Việt Nam, chờ thay giờ thật trước
  pilot), nhận ca ≤ 15 phút, liên hệ khách lần đầu ≤ 30 phút, cập
  nhật ≤ 2 giờ, kết luận trong ngày làm việc. Kênh hỗ trợ hiển thị
  cho khách lấy từ `SystemConfig`, không hard-code; không bịa tên
  người hay số điện thoại trực trong repo/issue (roster thật lưu ở
  nơi vận hành nội bộ).
- **Phân tách quyền:** nhân viên chỉ truy vấn/ghi nhận hoàn cho đơn
  mình phụ trách, `support_lead` cho mọi đơn và là chủ mọi chênh
  lệch tiền/cổng (`REC-*`); người khác → `403 SUPPORT_FORBIDDEN` và
  ghi audit `DENIED`. Mọi lần ghi thành công (kể cả lặp idempotent)
  ghi audit không PII. Ngoại lệ về tiền ngoài quy tắc đã chốt (giảm
  giá, hoàn phí, giữ giá cũ) và mọi quyết định mở thu tiền/xuất vé
  thật thuộc PO (Nguyen); PM chốt thay theo ủy quyền kèm biên bản.
- **Dừng nhận đơn:** cờ `SystemConfig.featureFlags` khóa phía máy
  chủ, fail-closed (`HOLD_NOT_ACCEPTING` / `PAYMENT_NOT_ACCEPTING` /
  `TICKETING_NOT_ACCEPTING`); IPN/truy vấn/hoàn/đối soát đơn cũ vẫn
  chạy trong lúc dừng (OTA-051/073/074).

## Bằng chứng kiểm thử (điều kiện nghiệm thu 2)

Bằng chứng là bộ test đã chạy trên `main` cho từng mắt xích (đã loại
dữ liệu nhạy cảm, dữ liệu giả): giao dịch/chống thu trùng
(`payment-transaction`, `payment-already-collected`), IPN
(`payment-ipn`), truy vấn mất IPN + `LATE_PAID` + ghi nhận hoàn
(`payment-reconciliation`), đối soát truy vết/chủ xử lý
(`settlement-reconciliation`), quy trình bán/hoàn
(`sales-refund-process`) và test khóa biên bản này
(`payment-collection-acceptance`). Kết quả chạy thật của lượt chốt
ghi trong comment issue #64 và issue [QA] độc lập đi kèm; không
claim pass khi chưa chạy. Docker/compose thật chưa chạy trên VM của
Muse — kiểm chứng khi chuẩn bị bản 100%/pilot.

## Giới hạn chờ đối tác (không tự bịa để bán thật)

- Cổng thanh toán + hợp đồng/sandbox, đơn vị thu tiền và xuất hóa
  đơn, quyền xuất vé qua đại lý/BGT: chưa có — theo dõi OTA-002 (#3)
  và quyết định phạm vi/thu tiền OTA-001 (#2). Cho tới khi có đối tác
  và QA sandbox đạt: `featureFlags.payment/ticketing` mặc định tắt,
  capability guard OTA-045 ép tắt kể cả khi DB bật nhầm, không đặt vé
  thật, không thu tiền thật, không hoàn tiền thật, không xuất vé thật.
- Định dạng file/import đối soát tự động và lịch chạy đối soát chờ
  định dạng thật của cổng (OTA-065); mẫu nghiệm thu này chạy lại
  nguyên vẹn trên sandbox thật trước pilot bán thật.

## Ai duyệt thay đổi

Thay đổi kết luận nghiệm thu này (mẫu chạy, truy vết, SLA, phân tách
quyền) do Nguyen/PO duyệt; PM được chốt theo ủy quyền 2026-12-12 kèm
biên bản ghi rõ căn cứ. Thay đổi phải cập nhật tài liệu này và test
khóa nội dung `apps/api/test/payment-collection-acceptance.test.ts`
trong cùng lượt, kèm QA độc lập.
