# OTA-065 — Đối soát cổng thanh toán với giao dịch, PNR, chứng từ, hoàn, phí

Trạng thái: **engine đối soát trên dữ liệu mẫu/giả, chưa có cổng thật.**
Chưa có hợp đồng/sandbox cổng thanh toán (OTA-051 chờ PO chốt phương án
thu tiền), nên lượt này dựng engine thuần
`apps/api/src/settlement-reconciliation.ts` (`reconcileSettlement`) +
bộ mẫu kiểm thử `apps/api/test/settlement-reconciliation.test.ts`.
Không gọi cổng thật, không thu/hoàn tiền thật, không xuất vé. Khi có
file/báo cáo đối soát của cổng thật, chỉ cần map file đó về
`GatewaySettlementLine[]` và đọc dữ kiện đơn từ store; chưa có
endpoint/import file trong lượt này.

## Đầu vào

Dòng đối soát cổng (`GatewaySettlementLine`):

| Trường | Ý nghĩa |
| --- | --- |
| `gatewayTransactionId` | Mã của dòng phía cổng (dòng PAYMENT: mã giao dịch cổng đã lưu ở OTA-054) |
| `paymentTransactionId` | Mã giao dịch nội bộ cổng khai thuộc về (tùy chọn) |
| `refundEvidenceRef` | Với dòng REFUND: mã bằng chứng khoản hoàn đã ghi (OTA-055) |
| `kind` | `PAYMENT` / `REFUND` / `FEE` |
| `amountVnd` | Số tiền VND nguyên (FEE được phép 0) |
| `currency` | Kỳ vọng `VND` |

Dữ kiện nội bộ mỗi đơn (`SettlementOrderFacts`): trạng thái đơn, tổng
tiền + phí dịch vụ snapshot khách đã chấp nhận (OTA-028), PNR **đã
che**, chứng từ vé **đã che** (OTA-056), giao dịch (OTA-053/054) và
khoản hoàn đã ghi (OTA-055). Đầu ra không chứa tên/SĐT/email khách,
PNR đầy đủ hay số chứng từ đầy đủ — kể cả dạng đã che cũng không
xuất hiện trong báo cáo.

Phí kỳ vọng là phí snapshot của đơn, không phải bảng phí: bảng phí
dịch vụ vẫn chờ PO duyệt (OTA-026, #27). Lệch phí nghĩa là "phí cổng
đối soát khác phí khách đã chấp nhận".

## Đầu ra

`SettlementReconciliationReport`: số đơn/dòng đã kiểm, số khớp
thanh toán/hoàn/phí, tổng tiền hai phía (cổng đối soát vs nội bộ đã
thu/đã hoàn, phí cổng vs phí snapshot của đơn đã đối soát thanh
toán) và danh sách chênh lệch. Mỗi chênh lệch có:

- `referenceCode`: `REC-<mã loại>-<10 hex>` từ hash của khóa ổn định
  (loại + mã đơn/giao dịch/cổng/bằng chứng) — chạy lại cùng dữ liệu
  ra đúng mã cũ để trích dẫn khi khiếu nại cổng.
- `ownerRole`: chủ xử lý — tiền/cổng thuộc `support_lead`, PNR/chứng
  từ thuộc `support` (vai trò nhân viên hiện có, OTA-042).
- `action`: mã bước xử lý tiếp theo; `severity`, số tiền kỳ vọng/thực
  tế và mô tả tiếng Việt không PII.

## Loại chênh lệch → chủ xử lý

| Loại | Chủ | Khi nào |
| --- | --- | --- |
| `INVALID_GATEWAY_LINE` | support_lead | Dòng sai loại/số tiền/mã/tiền tệ |
| `DUPLICATE_GATEWAY_LINE` | support_lead | Trùng dòng, hoặc giao dịch/đơn có 2 dòng thanh toán/phí |
| `GATEWAY_LINE_UNKNOWN_TRANSACTION` | support_lead | Dòng cổng không khớp giao dịch nội bộ |
| `GATEWAY_REFERENCE_MISMATCH` | support_lead | Mã cổng dòng PAYMENT khác mã đã lưu |
| `GATEWAY_CURRENCY_MISMATCH` | support_lead | Tiền tệ khác VND |
| `GATEWAY_AMOUNT_MISMATCH` | support_lead | Số tiền cổng lệch số tiền giao dịch |
| `SETTLED_NOT_PAID` | support_lead | Cổng đã đối soát nhưng giao dịch chưa thu (FAILED/OPEN…) |
| `PAID_NOT_SETTLED` | support_lead | Đã thu tiền nhưng chưa có dòng đối soát |
| `ORDER_TOTAL_MISMATCH` | support_lead | Số tiền giao dịch lệch tổng đơn đã chốt |
| `REFUND_SETTLED_NOT_RECORDED` | support_lead | Cổng hoàn nhưng nội bộ chưa ghi |
| `REFUND_AMOUNT_MISMATCH` | support_lead | Số hoàn cổng lệch số đã ghi |
| `REFUND_NOT_SETTLED` | support_lead | Đã ghi hoàn nhưng cổng chưa đối soát |
| `REFUND_EXCEEDS_PAID` | support_lead | Tổng hoàn vượt tổng đã thu |
| `FEE_AMOUNT_MISMATCH` | support_lead | Phí cổng lệch phí snapshot |
| `FEE_LINE_MISSING` | support_lead | Đã đối soát thanh toán, phí > 0 nhưng thiếu dòng phí |
| `PAID_WITHOUT_PNR` | support | Đã thu tiền, còn tiền giữ, chưa có PNR hãng |
| `TICKETED_WITHOUT_DOCUMENTS` | support | Đơn TICKETED nhưng không có chứng từ |
| `DOCUMENTS_WITHOUT_TICKETED_ORDER` | support | Có chứng từ nhưng đơn chưa TICKETED |
| `REFUNDED_AFTER_TICKETING` | support_lead | Đã xuất vé nhưng hoàn toàn bộ |

## Giới hạn đã biết

- Chưa endpoint/import file đối soát, chưa lịch chạy tự động, chưa
  lưu báo cáo vào DB — cần định dạng file thật của cổng (OTA-051).
- Dòng REFUND không kèm `refundEvidenceRef` được khớp theo tổng hoàn
  đã ghi của giao dịch; hoàn từng phần nhiều lần nên kèm mã bằng
  chứng để khớp từng khoản.
- Một đơn một dòng phí: nếu cổng thật tách phí theo từng giao dịch
  (đơn thu nhiều lần) cần sửa quy tắc `FEE_LINE_MISSING`/trùng phí
  theo định dạng thật.
