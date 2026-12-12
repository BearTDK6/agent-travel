# Chống đặt trùng và outbox sự kiện — OTA-029 (#30)

TEST-CASES.md trong bộ handoff chưa được giao nên các ca kiểm thử dưới đây
được định nghĩa tại đây (theo cùng cách TC-08 ở `docs/package-comparison.md`
và TC-15 ở `docs/order-snapshot.md`). Mọi dữ liệu trong ví dụ đều là dữ
liệu giả; không đặt vé thật, không gọi BGT production.

## Mô hình

Ba lớp phòng thủ, theo thứ tự:

1. **Idempotency-Key + hash nội dung.** Client gửi `Idempotency-Key` trên
   `POST /api/v1/orders` và `POST /api/v1/orders/:id/book`. Server tính
   `payloadHash(body)` = SHA-256 của JSON đã chuẩn hóa (key sắp xếp theo
   thứ tự từ điển, xem `domain.ts`). Cùng key + cùng hash → trả lại đúng
   tài nguyên đã tạo (replay, không tạo mới). Cùng key + hash khác → `409
   IDEMPOTENCY_CONFLICT`. Key chỉ có hiệu lực trong một session.
2. **Khóa nghiệp vụ PostgreSQL.** `createOrder` khóa dòng báo giá
   `SELECT ... FOR UPDATE` trước khi kiểm tra và chèn đơn; `bookOrder`
   khóa dòng đơn `FOR UPDATE` trước khi tạo lệnh giữ. Hai yêu cầu đồng
   thời trên cùng đơn/báo giá bị tuần tự hóa bởi khóa dòng, không thể cùng
   chèn.
3. **Ràng buộc duy nhất (phòng thủ cuối).** Một đơn cho một báo giá
   (`orders.quote_id UNIQUE`), một lệnh giữ cho một đơn
   (`hold_commands.order_id UNIQUE`), một kết quả cho một key
   (`idempotency_keys` PK theo session + operation + key). Vi phạm ràng
   buộc trả `409` và được replay về đơn đã tồn tại khi đúng key + hash.

## Bảng `order_events` (outbox audit trail)

Append-only, ghi trong **cùng giao dịch** với thay đổi trạng thái mà nó
mô tả:

| type | Ghi ở đâu | Khi nào |
| --- | --- | --- |
| `ORDER_CREATED` | `PgStore.createOrder` | Cùng tx chèn đơn |
| `BOOK_INITIATED` | `PgStore.bookOrder` | Cùng tx tạo lệnh giữ (chỉ khi `INSERT hold_commands` thật sự chèn được 1 dòng) |
| `BOOK_HELD` | worker `processOnce` | Cùng tx đánh dấu đơn HELD / lệnh DONE |
| `BOOK_UNKNOWN` | worker `processOnce` | Cùng tx park đơn/lệnh ở UNKNOWN (mất phản hồi) |
| `BOOK_RECONCILED` | worker `processOnce` | Cùng tx đối soát UNKNOWN → HELD bằng `client_ref` |

Tính chất:

- Đơn đã commit luôn có event `ORDER_CREATED`; lần thử bị rollback
  (vd vi phạm ràng buộc) không để lại event mồ côi.
- Chỉ có đúng một `BOOK_INITIATED` cho một lệnh giữ: replay cùng key
  không ghi thêm, book bằng key mới trên đơn đã PENDING cũng không.
- Payload chỉ chứa dữ kiện không phải PII: `orderCode`, `quoteId`,
  `totalPriceVnd`, `serviceFeeVnd`, `commandId`, `clientRef`,
  `scenario`. Không tên, email, SĐT, ngày sinh, mã giữ chỗ.
- `seq BIGSERIAL` là thứ tự toàn cục của event; đọc theo
  `(order_id, seq)`.
- `InMemoryStore` mirror cùng ngữ nghĩa (event chỉ ghi khi lệnh thật sự
  được tạo) để test chạy không cần DB, nhưng **PostgreSQL mới là source
  of truth cho khóa liên tiến trình** — khóa dòng và ràng buộc duy nhất
  không tồn tại ở bản in-memory.

## Ca kiểm thử

### TC-16 — Book đồng thời chỉ tạo một lệnh giữ

- **Setup:** đơn ở trạng thái DRAFT (đã tạo qua search → quote → order).
- **Bước:** gửi 5 `POST /book` đồng thời, mỗi lần một `Idempotency-Key`
  khác nhau (cùng nội dung), hoặc gọi song song `store.bookOrder` 5 lần.
- **Kỳ vọng:** cả 5 đều `202` + trạng thái `PENDING`; đúng 1 dòng
  `hold_commands` cho đơn; đúng 1 event `BOOK_INITIATED`; worker sau đó
  chỉ xử lý 1 lệnh.
- **Biến thể:** gửi lại cùng key → `202` cùng đơn, không thêm lệnh/event.

### TC-17 — Idempotency-Key + hash nội dung

- **Cùng key + cùng body** tạo đơn → `201` cùng `orderId` (replay).
- **Cùng key + body đổi 1 trường** (vd tên hành khách) → `409
  IDEMPOTENCY_CONFLICT`.
- **Key khác + cùng báo giá** tạo đơn lần 2 → `409 QUOTE_ALREADY_USED`.
- **Book cùng key + body khác** → `409 IDEMPOTENCY_CONFLICT`.
- **Hash:** `payloadHash` không phụ thuộc thứ tự key (kể cả lồng nhau),
  đổi giá trị trong mảng/lồng nhau → hash đổi.

### TC-18 — Command + event trong cùng giao dịch

- **Tạo đơn** → event `[ORDER_CREATED]` với payload đúng
  `orderCode`/`quoteId`/tổng tiền; không chứa PII (grep toàn bộ event
  log không ra email/SĐT/ngày sinh/tên giả).
- **Book** → thêm `BOOK_INITIATED`, `seq` tăng dần theo thứ tự ghi.
- **Book lại** (key cũ hoặc key mới) → không thêm event.
- **Thử tạo đơn lỗi** (báo giá đã dùng → `409`) và **book lỗi**
  (sai session → `404`) → số event không đổi.
- **Worker:** đường success ghi `BOOK_HELD`; đường lost-response ghi
  `BOOK_UNKNOWN` rồi đối soát ghi `BOOK_RECONCILED`; lỗi khi ghi event
  rollback toàn bộ lần xử lý (đơn/lệnh giữ nguyên trạng thái cũ).
- **Đọc:** `listOrderEvents` chỉ trả event của đơn thuộc đúng session.

## Giới hạn đã biết

- Chưa xoay khóa mã hóa PII (xem OTA-028): đổi khóa → đơn cũ không đọc
  được, fail closed.
- Worker ghi event bằng SQL thô trong `hold.ts`; nếu bảng `order_events`
  chưa migrate (DB tạo trước OTA-029) thì worker lỗi và rollback lần xử
  lý — chạy migration của API trước khi chạy worker mới.
- Event log là audit nội bộ, chưa có endpoint đọc công khai; kiểm chứng
  qua `Store.listOrderEvents` (test/probe).
