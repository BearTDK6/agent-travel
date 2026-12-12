# Mất phản hồi, đối soát theo tham chiếu và hết hạn khóa thanh toán (OTA-032, #33)

Phụ thuộc OTA-029 (chống đặt trùng + outbox, #30) và OTA-031 (Retrieve, #32).
Toàn bộ là fake/mock: không gọi Airdata/BGT thật, không đặt vé/thu tiền/xuất
vé thật. Adapter thật thay hai seam `confirmHold()` / `lookupByReference()`
trong `apps/worker/src/hold.ts`, máy trạng thái giữ nguyên.

## Nguyên tắc

1. **Không bao giờ phát lại Book khi chưa có bằng chứng.** Tiến trình chết
   sau lúc gửi để lại lệnh `DISPATCHING` cũ (>30s): worker chỉ *tra cứu*
   theo `client_ref` (`lookupByReference`), `attempts` (số lần gửi Book)
   không tăng. Lệnh `DONE`/`ESCALATED` không bao giờ xử lý lại.
2. **Tra cứu có giới hạn.** Tra cứu chưa kết luận được (hãng chưa xác nhận
   cũng chưa phủ nhận mã tham chiếu) đếm `hold_commands.reconcile_attempts`
   và hẹn lần tra tiếp theo bằng `next_reconcile_at`, backoff
   5s → 10s → 20s → 40s. Tối đa `MAX_RECONCILE_ATTEMPTS = 5` lần.
3. **Hết giới hạn thì chuyển hỗ trợ.** Lần tra thứ 5 vẫn chưa kết luận:
   lệnh → `ESCALATED` (`escalated_at`), đơn → `SUPPORT_REVIEW`
   (`support_escalated_at`), ghi event `SUPPORT_ESCALATED` + dòng
   reconciliation `ESCALATED` (chỉ hash sha256 của tham chiếu) trong cùng
   transaction. Kênh hỗ trợ hiển thị cho khách lấy từ `SystemConfig`,
   không hard-code. Worker không đụng vào đơn nữa; người trực xử lý theo
   kịch bản vận hành (OTA-038).
4. **Khóa thanh toán có hạn.** Khi gửi giữ chỗ, worker ghi
   `orders.payment_lock_expires_at` = hạn giữ (2h) và `pay_by` cùng mốc.
   Worker quét đầu mỗi vòng: đơn `HELD`/`UNKNOWN` quá hạn khóa mà chưa
   thanh toán → `EXPIRED`, event `PAYMENT_LOCK_EXPIRED`, dòng reconciliation
   `EXPIRED` — không khóa thanh toán/đặt lại vô hạn, và không đối soát
   thành `HELD` muộn sau hạn. Đơn `SUPPORT_REVIEW` *không* bị quét hết hạn:
   hỗ trợ đang giữ ca, khóa đã được giải phóng tại thời điểm chuyển giao
   (`payment_lock_expires_at` = lúc escalate).
5. **Retrieve không đoán.** Tham chiếu chưa kết luận → retrieve trả
   `NOT_READY`, không ghi đè trạng thái. Đơn `EXPIRED` không được retrieve
   hồi sinh.

## Kịch bản fake

| Scenario | Book | Tra cứu theo tham chiếu |
|---|---|---|
| `lost-response` | `UNKNOWN` | thấy giữ chỗ → `HELD` (TC-22) |
| `lost-response-unresolved` | `UNKNOWN` | chưa kết luận mọi lần → backoff → `SUPPORT_REVIEW` sau 5 lần |
| `sold-out` / `rejected` | `REJECTED` | từ chối → `REJECTED` |
| còn lại | `HELD` | `HELD` |

`lost-response-unresolved` chỉ dùng cho test/probe, không có trong danh sách
kịch bản demo trên web.

## Dữ liệu

- `hold_commands.reconcile_attempts / next_reconcile_at / escalated_at`
- `orders.payment_lock_expires_at / support_escalated_at`
  (migration idempotent trong `apps/api/src/schema.ts`; đơn `HELD`/`UNKNOWN`
  cũ được backfill khóa từ `hold_until`)
- Event: `RECONCILE_INCONCLUSIVE`, `SUPPORT_ESCALATED`,
  `PAYMENT_LOCK_EXPIRED` (payload chỉ id/số lần, không PII/PNR)
- API đơn trả thêm `paymentLockExpiresAt`, `supportEscalatedAt`;
  `nextStep` cho `SUPPORT_REVIEW`/`EXPIRED` ở `orderPresentation`.

## Chưa kiểm chứng

- Tra cứu tham chiếu trên Airdata thật (chờ OTA-002 + sandbox): adapter
  thật phải map "không tìm thấy" vs "chưa kết luận" — chỉ "chưa kết luận"
  mới đếm vào giới hạn 5 lần; "không tìm thấy chắc chắn" cần quyết định
  nghiệp vụ riêng (chưa chốt, không tự đoán thành `REJECTED`).
- Thanh toán thật chưa bật (`featureFlags.payment=false`): hết hạn khóa
  hiện chỉ đổi trạng thái đơn, chưa có hoàn tiền/hủy giữ chỗ phía hãng.
- Ngưỡng 5 lần + backoff là mặc định kỹ thuật, PO/vận hành có thể chỉnh
  khi chốt SLA hỗ trợ (OTA-038).
