# OTA-045 — Xác minh khả năng thanh toán và xuất vé

Trạng thái: **chưa đủ điều kiện thu tiền / xuất vé — cờ thu tiền giữ tắt.**
Tài liệu này là bằng chứng đối chiếu đã loại dữ liệu nhạy cảm theo điều
kiện nghiệm thu của OTA-045 (#46). Không có secret, dữ liệu khách, PNR
hay OTP thật nào trong tài liệu; mọi kiểm chứng dưới đây chạy trên dữ
liệu giả / fake provider.

## Kết luận theo điều kiện nghiệm thu

| Điều kiện nghiệm thu | Kết quả |
|---|---|
| Chốt phương án tự động hoặc có người trực, không có phương án thì giữ cờ thu tiền tắt | **Chưa có phương án được PO chốt** (quyết định thuộc OTA-051, phụ thuộc OTA-038 + OTA-045) và chưa có đối tác cổng/đại lý. Áp dụng nhánh an toàn: `featureFlags.payment=false`, `featureFlags.ticketing=false`, và guard fail-closed ép tắt kể cả khi DB bị bật nhầm (xem dưới). |
| Đính kèm bằng chứng kiểm thử / biên bản duyệt đã loại dữ liệu nhạy cảm | Tài liệu này + `apps/api/test/payment-capability.test.ts` + kết quả lint/typecheck/test/build ghi trong comment issue #46 và issue [QA] của OTA-045. |

## Ma trận đối chiếu

| Hạng mục | Hiện trạng đã kiểm chứng trong code | Chưa kiểm chứng được (cần đối tác/PO) | Việc S4 tương ứng |
|---|---|---|---|
| API cổng thanh toán (tạo giao dịch, chuyển hướng) | Không có endpoint thu tiền nào (`POST /orders/:id/payments`, `/pay` → 404, có test). Tổng tiền do BE tính (VND nguyên), snapshot giá + phiên bản phí đã lưu theo đơn (OTA-018/026) nên cổng tương lai thu đúng một số tiền đã chốt. | Nhà cung cấp, hợp đồng, mã cửa hàng, sandbox, phương thức (thẻ/QR/ví), phí cổng, hạn phiên thanh toán. | OTA-053: mã giao dịch riêng, khóa theo đơn, hạn an toàn, chuyển hướng cổng. |
| IPN / webhook | Không có endpoint IPN (`/payments/ipn`, `/payment/ipn` → 404, có test) — không bề mặt tấn công khi chưa có cổng. Mẫu chống trùng đã có sẵn để tái dùng: Idempotency-Key + ràng buộc DB + outbox (OTA-010/029/041). | Thuật toán chữ ký, khóa bí mật, định dạng payload, chính sách retry/ack của cổng, IP whitelist nếu có. | OTA-054: kiểm tra chữ ký, mã cửa hàng, số tiền, đơn vị, tiền tệ, mã đối soát. |
| Truy vấn trạng thái giao dịch | Chưa có giao dịch nên chưa có gì để truy vấn; mẫu đối soát mất phản hồi đã chạy cho Book/Retrieve (`UNKNOWN` → reconcile, không gửi lại mù — OTA-030/032). | API truy vấn của cổng, tần suất/giới hạn, cách tách thanh toán muộn và ghi nhận hoàn. | OTA-055: truy vấn khi mất IPN, thanh toán muộn, hoàn có bằng chứng. |
| Áp dụng hạn giữ | Đã có và đã QA: `payBy`/`paymentLockExpiresAt` theo hạn giữ, quá hạn chưa trả → `EXPIRED` không thu tiền; `paymentBlocked=true` + `payBy=null` khi PARTIAL (OTA-043), đổi giờ (OTA-043) hoặc chênh giá sau giữ (OTA-044); nhắc hạn qua outbox (OTA-041). Hạn an toàn cho phiên cổng (trừ hao thời gian IPN) chưa đặt vì chưa có cổng. | Hạn an toàn cụ thể (phút) và xử lý tiền về sát/sau hạn giữ — cần PO chốt ở OTA-051. | OTA-053 (hạn an toàn), OTA-055 (tiền về muộn). |
| Xuất vé qua đại lý | Không có endpoint xuất vé (`/ticket`, `/ticketing` → 404, có test); bàn hỗ trợ không có action book/ticket (OTA-042, 404 kể cả lead). Retrieve đối chiếu PNR đã có (OTA-031/037) để kiểm tra lại trước/sau xuất. | Quyền xuất vé của đại lý/BGT (OTA-002 còn mở), tự động hay nhân viên xuất, kiểm tra lại giá/trạng thái trước xuất, định dạng vé gửi khách. | OTA-056: một luồng xuất tự động hoặc hỗ trợ nhân viên kèm kiểm tra lại; OTA-057: đường dẫn vé có kiểm tra quyền. |

## Guard fail-closed (code lượt này)

- `apps/api/src/payment-capability.ts`: năng lực chỉ là `verified` khi
  vận hành đặt `PAYMENT_TICKETING_CAPABILITY=verified`. Mặc định và mọi
  giá trị khác đều là `disabled` kèm lý do.
- `GET /api/v1/system-config` áp guard: khi chưa verified,
  `payment`/`ticketing` luôn trả `false` dù `SystemConfig` trong DB có
  bật — FE không bao giờ quảng bá nút thu tiền/xuất vé chưa dùng được.
  Dữ liệu DB không bị sửa, mở cờ sau này không cần migration.
- **Chỉ đặt `PAYMENT_TICKETING_CAPABILITY=verified` sau khi** OTA-051
  (PO chốt phương án + người xử lý tiền về muộn + đối soát) và
  OTA-053→056 đã QA đạt trên sandbox thật. Đặt biến này một mình không
  tạo ra endpoint thu tiền; nó chỉ gỡ guard quảng bá cờ.
- Test: `apps/api/test/payment-capability.test.ts` (mặc định tắt, giá
  trị lạ vẫn tắt, DB bật nhầm vẫn bị ép tắt qua HTTP, verified mới mở,
  6 đường dẫn thu tiền/IPN/xuất vé đều 404 `NOT_FOUND`).

## Cần PO / đối tác quyết trước khi mở cờ

1. Phương án thu tiền + xuất vé: tự động hoàn toàn, có người trực, hay
   lai theo giờ — và người trực/SLA (liên quan OTA-038 #39, OTA-051).
2. Nhà cung cấp cổng thanh toán + hợp đồng/sandbox, đơn vị thu tiền và
   xuất hóa đơn, bảng phí dịch vụ cuối cùng (OTA-026 #27).
3. Quyền xuất vé qua đại lý/BGT và điều kiện kiểm tra lại trước xuất
   (OTA-002 #3, OTA-056).
4. Quy tắc tiền về muộn, hoàn tiền, chênh giá khi thu (OTA-044/051/055).

Cho tới khi các mục trên được chốt và QA sandbox đạt: không đặt vé
thật, không thu tiền thật, không xuất vé thật — đúng quy tắc cứng của
repo và nhãn `needs:external` của issue.
