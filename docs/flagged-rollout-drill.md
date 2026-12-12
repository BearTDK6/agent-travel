# OTA-074 — Triển khai theo cờ và diễn tập khôi phục (#75, TC-42)

Triển khai tính năng mới theo cờ `SystemConfig.featureFlags`
(`hold`/`payment`/`ticketing`, DB, phục vụ ở
`GET /api/v1/system-config`) và diễn tập quay lui: **tắt cờ trước, hạ
phiên bản sau** (checklist đầy đủ ở docs/release-rollback.md). Tài
liệu này ghi phần khóa ghi nguy hiểm ở máy chủ, theo dõi hàng đợi khi
rollback, cách tắt theo nguồn, và biên bản diễn tập đã loại dữ liệu
nhạy cảm.

## Khóa ghi nguy hiểm ở máy chủ (không chỉ ở FE)

Cả ba cờ đều được API/store thực thi, fail-closed (chỉ `true` tường
minh mới mở; payload hỏng/thiếu cờ coi như tắt):

| Cờ tắt | Ghi mới bị khóa | Vẫn chạy (giao dịch cũ) |
| --- | --- | --- |
| `hold=false` (OTA-073) | Tạo đơn mới, book giữ chỗ mới → `503 HOLD_NOT_ACCEPTING` | Replay idempotency, tra cứu, tìm chuyến/báo giá |
| `payment=false` (OTA-074) | Tạo giao dịch thanh toán MỚI → `503 PAYMENT_NOT_ACCEPTING` | Reuse phiên `OPEN` đã tạo, IPN, đối soát, hoàn, `payment-status` |
| `ticketing=false` (OTA-074) | Claim xuất vé MỚI → `503 TICKETING_NOT_ACCEPTING`, provider không bị gọi | Replay idempotency của attempt cũ, reconcile attempt cũ |

Thứ tự tắt khi sự cố: `payment` → `ticketing` → `hold`
(docs/release-rollback.md). Kiểm tra cờ nằm **sau** kiểm tra
reuse/replay trong store (cả InMemory lẫn Postgres) nên giao dịch cũ
luôn trả lời được; mở lại cờ thì đúng các ghi bị từ chối chạy lại
được, không cần dọn dữ liệu. Lưu ý vận hành: mặc định seed
`payment=false`, `ticketing=false` — muốn UAT thanh toán/xuất vé giả
phải bật cờ tương ứng trong SystemConfig (ngoài env mode giả), đúng
như khi mở bán thật theo cờ.

## Bản trước đọc được schema mới

Migration (`apps/api/src/schema.ts`) chỉ **cộng thêm**:
`CREATE TABLE IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`, index mới —
không `DROP`, không `RENAME`, không đổi kiểu cột. Hạ phiên bản
FE/API không cần rollback DB; cột/bảng thừa để lại, dọn sau bằng
migration riêng. Quy tắc này được ghim bằng test tĩnh trong
`apps/api/test/rollback-drill.test.ts` để một migration phá vỡ tương
thích ngược bị bắt ngay ở CI, trước khi phát hành.

## Theo dõi hàng đợi khi rollback

`GET /api/v1/observability` khối `worker` (OTA-039,
docs/worker-monitoring-backup.md): độ sâu/ tuổi outbox
(`pending`/`dispatching`/`unknown`/`retrievePending`, tuổi lệnh cũ
nhất) và cảnh báo `WORKER_DOWN`, `OUTBOX_AGE_EXCEEDED`,
`ABANDONED_LOCK`. Khi tắt cờ/hạ bản: worker **vẫn** xử lý hàng đợi
của giao dịch cũ (đối soát lệnh `DISPATCHING`/`UNKNOWN` theo
`client_ref`, không gửi lại Book mù) — chỉ ghi mới từ khách bị khóa.
Theo dõi tới khi `pending`/`dispatching` về 0 hoặc mọi lệnh còn lại
đã có ca hỗ trợ; cảnh báo không tự chốt cứng, tự biến mất khi hàng
đợi được xử lý xong. Khối này chỉ chứa số đếm và tuổi, không id đơn
hay dữ liệu khách.

## Tắt theo nguồn

Hiện mỗi năng lực chỉ có **một nguồn** (giả): giữ chỗ qua
FakeFlightProvider trong worker, thanh toán qua cổng giả
(`PAYMENT_GATEWAY_MODE`), xuất vé qua provider giả
(`TICKETING_MODE`). Tắt theo nguồn = tắt độc lập từng năng lực bằng
cờ SystemConfig ở trên, cộng env mode/accept của từng nguồn
(`PAYMENT_GATEWAY_ACCEPT_NEW_PAYMENTS=false` ngừng nhận giao dịch
mới mà IPN/đối soát vẫn chạy, OTA-064) — một nguồn hỏng không kéo
theo hai nguồn còn lại. **Chưa có** registry nhiều nguồn thật (nhiều
nhà cung cấp chuyến bay/cổng thanh toán song song) nên chưa có công
tắc tắt từng nguồn thật; phần đó chỉ làm khi tích hợp nguồn thật
được duyệt (BGT/cổng thanh toán), không bịa cấu hình trước.

## Biên bản diễn tập — 2026-12-12 (dữ liệu giả, đã loại nhạy cảm)

Diễn tập tự động `apps/api/test/rollback-drill.test.ts` (TC-42),
API thật qua HTTP, cổng/provider giả, dữ liệu khách giả:

1. Cờ bật hết: đơn A thanh toán + xuất vé xong; đơn B đã giữ, phiên
   thanh toán `OPEN` chưa trả; đơn C đã giữ, chưa có phiên.
2. Tắt cả ba cờ: tạo phiên thanh toán mới cho C → 503
   `PAYMENT_NOT_ACCEPTING`, không ghi giao dịch nào; claim xuất vé
   mới cho B → 503 `TICKETING_NOT_ACCEPTING`, provider không bị gọi.
3. Giao dịch cũ vẫn xử lý: reuse phiên `OPEN` của B (200, đúng phiên
   cũ), IPN của B ghi nhận `PAID`, `payment-status` và tra cứu đơn A
   trả lời bình thường, replay claim xuất vé của A trả attempt cũ,
   reconcile A vẫn chạy.
4. Bật lại cờ: tạo phiên cho C và xuất vé cho B thành công ngay,
   dùng lại đúng Idempotency-Key đã bị từ chối.
5. Kiểm tra tĩnh: schema không có DDL phá vỡ (DROP/RENAME/đổi kiểu).

Giới hạn chưa chứng minh: diễn tập chạy trên store in-memory +
provider giả trên máy đội agent — đường Postgres dùng cùng logic
kiểm tra cờ trong transaction nhưng chưa diễn tập trên DB thật/company
server; chưa có nguồn thật để tắt theo nguồn thật; thời gian khôi
phục production vẫn cần diễn tập với bản sao lưu thật
(docs/restore-drill.md). Docker/compose không chạy được trên VM đội
agent nên không claim kết quả container.
