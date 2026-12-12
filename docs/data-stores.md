# Ba kho dữ liệu (OTA-005, #6)

Biên bản kho dữ liệu của OTA: kho nào giữ cái gì, kho nào là nguồn sự
thật, suy giảm thế nào khi kho phụ chết, và cấu hình sai bị từ chối ra
sao. Mã liên quan: `apps/api/src/db-config.ts` (kiểm tra cấu hình lúc
khởi động), `apps/api/src/schema.ts` (migration + seed),
`apps/api/src/store.ts`, `apps/api/src/samples.ts`,
`apps/api/src/perf.ts` (pool). Kiểm chứng:
`apps/api/test/db-config.test.ts`.

## 1. Ba kho

| Kho | Vai trò | Nguồn sự thật? | Khi chết/thiếu |
|---|---|---|---|
| PostgreSQL | Đơn, báo giá, tìm chuyến, lệnh giữ chỗ, thanh toán, xuất vé, hỗ trợ, cấu hình hệ thống, catalog | **Có** | API/worker không phục vụ được nghiệp vụ; production thiếu `DATABASE_URL` thì từ chối khởi động (mục 5) |
| MongoDB | Mẫu phản hồi nhà cung cấp đã lọc (provider samples, OTA-020) | Không | Suy giảm sang bộ nhớ trong tiến trình; đặt vé fake vẫn chạy |
| Bộ nhớ trong tiến trình | `InMemoryStore` (dev/test), mẫu dự phòng, bộ đếm analytics, giới hạn theo IP | Không | Mất khi restart; chỉ một tiến trình; không dùng cho production |

**Redis đã gỡ** (#133): không service Redis trong
`docker-compose.yml`, không đường mã nào dùng Redis. Chỉ thêm lại khi
có nhu cầu cache/queue thật và issue riêng.

### PostgreSQL — nguồn sự thật

- `PgStore` (`store.ts`) là bản triển khai nghiệp vụ thật; worker poll
  `hold_commands` và ghi kết quả giữ chỗ/đối soát/thông báo vào cùng
  DB. Ràng buộc duy nhất trong DB là tuyến phòng thủ cuối chống trùng
  Book (một đơn/một báo giá, một lệnh giữ/một đơn, một kết quả/một
  Idempotency-Key — xem đầu `schema.ts`).
- PII mã hoá khi lưu bằng `pii.ts` (OTA-028); kho trong bộ nhớ không
  có "khi lưu" nên giữ bản rõ — một lý do nữa không trỏ production
  vào nó.
- **Giới hạn pool** (OTA-067, `poolConfigFromEnv` trong `perf.ts`):
  pool API tường minh thay vì mặc định ngầm của `pg`:

  | Biến | Mặc định | Khoảng kẹp | Sai giá trị |
  |---|---|---|---|
  | `DB_POOL_MAX` | 10 | 1..50 | về mặc định |
  | `DB_POOL_IDLE_TIMEOUT_MS` | 30000 | 0..300000 | về mặc định |
  | `DB_POOL_CONNECTION_TIMEOUT_MS` | 5000 | 100..60000 | về mặc định |

  `connectionTimeoutMillis` mặc định của `pg` là 0 (chờ vô hạn một
  client trống); 5 giây biến quá tải thành lỗi nhanh thay vì độ trễ
  không giới hạn. Worker dùng pool riêng cố định `max: 2`
  (`apps/worker/src/index.ts`) và tự thoát mã 1 khi thiếu
  `DATABASE_URL`.
- `GET /ready` kiểm tra PostgreSQL trả lời được; healthcheck compose
  của API dùng `/ready` nên worker/web chỉ lên khi DB sẵn sàng.

### MongoDB — mẫu đã lọc, suy giảm được

- Chỉ chứa mẫu phản hồi tìm chuyến qua danh sách cho phép
  (`buildSearchSample` trong `samples.ts`): không session, không
  khách/liên hệ, không token/khóa, không PNR/OTP — trường không được
  nêu tên thì không lọt vào được.
- **TTL 7 ngày**: index TTL trên `recordedAt` (BSON Date); sink bộ nhớ
  tự cắt mẫu hết hạn mỗi lần ghi.
- **Quota**: một mẫu cho mỗi `searchId` (index duy nhất / khử trùng);
  sink bộ nhớ tối đa 100 mẫu, vượt thì bỏ và đếm `droppedQuota`.
- **Suy giảm**: `MONGO_URL` không đặt → sink bộ nhớ có giới hạn;
  MongoDB chết → ghi mẫu thất bại được đếm `writeErrors`, nghỉ 60
  giây trước khi thử lại (không bão thử lại theo từng lượt tìm),
  timeout chọn server 2 giây. Sink không bao giờ ném lỗi và không
  chặn luồng đặt vé — tắt MongoDB vẫn đặt được trên fake. Không bao
  giờ `await record()` trên đường request (#133).
- Trạng thái sink xem ở `GET /health` (trường `samples`). Chi tiết:
  `docs/provider-samples.md`.

### Bộ nhớ trong tiến trình — giới hạn rõ

- `InMemoryStore` mô phỏng cùng ngữ nghĩa nghiệp vụ (idempotency,
  duy nhất báo giá→đơn, duy nhất lệnh giữ) để test API và dev cục bộ
  không cần Docker chạy được. Worker không chạy trên kho này: lệnh
  giữ/thông báo xếp hàng mãi ở `PENDING`.
- Mọi thứ mất khi restart, không chia sẻ giữa các tiến trình, không
  mã hoá PII. Ngoài `InMemoryStore` còn: sink mẫu dự phòng (tối đa
  100), bộ đếm analytics ẩn danh, bucket giới hạn theo IP (tối đa
  10.000 khóa, `rate-limit.ts`) — tất cả đều là trạng thái phụ, mất
  cũng không mất đơn.
- Production không bao giờ được rơi vào kho này một cách lặng lẽ:
  mục 5.

## 2. Synchronize tắt — chỉ migration tường minh

- Không có ORM và không có chế độ synchronize tự sửa schema theo
  model. Schema chỉ đổi qua migration tường minh, idempotent trong
  `apps/api/src/schema.ts` (`MIGRATION_SQL` + `runMigrations`):
  mọi `CREATE TABLE`/`CREATE INDEX` có `IF NOT EXISTS`, mọi
  `ADD COLUMN` có `IF NOT EXISTS`, không `DROP`/`TRUNCATE` (test
  tĩnh trong `db-config.test.ts` giữ điều này).
- `DB_SYNCHRONIZE` tồn tại chỉ để **từ chối**: đặt `true`/`1`/`yes`
  (không phân biệt hoa thường) → API và migrate từ chối khởi động với
  thông điệp nói rõ synchronize tắt, chỉ migration tường minh. Giá
  trị lạ khác (`no`, `off`, `on`, `2`, …) cũng bị từ chối để không
  âm thầm hiểu sai. Chỉ `false`/`0`/rỗng/không đặt là được chấp nhận.
- Đổi schema = sửa `schema.ts` trong một issue OTA, kèm test; không
  sửa tay DB production rồi để mã đuổi theo.

## 3. Seed dữ liệu giả

`runMigrations` chạy migration rồi seed, mọi bước idempotent:

- **SystemConfig**: chèn mặc định Muse (`DEFAULT_SYSTEM_CONFIG`,
  thương hiệu "Muse Travel", phí/kênh hỗ trợ mặc định) bằng
  `ON CONFLICT (id) DO NOTHING` — chạy lại không bao giờ ghi đè cấu
  hình PO đã sửa. FE đọc qua `GET /api/v1/system-config`; không
  hard-code thương hiệu/phí/kênh hỗ trợ (quyết định PO 2026-12-10).
- **Catalog sân bay/hãng** (OTA-015): mirror catalog trong mã
  (`catalog.ts`, 23 sân bay gồm 1 sân bay inactive, 5 hãng) vào bảng
  `airports`/`airlines` bằng upsert theo mã
  (`ON CONFLICT (code) DO UPDATE`, trường catalog thắng, không xoá
  dòng nào để ánh xạ nhà cung cấp không mất đích FK).
- **Không seed khách/đơn thật**: demo fake không có dữ liệu khách
  thật nào trong seed; đơn chỉ sinh ra qua luồng đặt vé fake với dữ
  liệu giả người dùng nhập. Không secret/PNR/OTP thật trong
  code/seed/docs.

## 4. Migrate DB trắng

- **Compose tự chạy**: service `api` chạy
  `node dist/migrate.js && node dist/index.js`, chờ healthcheck
  PostgreSQL; migrate tự thử lại tối đa 15 lần cách 2 giây cho server
  lạnh. DB trắng → `docker compose up --build` là đủ; reset dữ liệu
  demo bằng `docker compose down -v` rồi up lại (xoá volume).
- **Chạy tay** (dev trên host, PostgreSQL đã có sẵn):

  ```sh
  pnpm install --frozen-lockfile
  pnpm --filter @ota/contracts build
  pnpm --filter @ota/api build
  DATABASE_URL=postgres://<user>:<pass>@localhost:5432/<db> \
    node apps/api/dist/migrate.js
  ```

  Chạy lại lệnh trên bất kỳ lúc nào cũng an toàn (idempotent): schema
  giữ nguyên, SystemConfig PO đã sửa không bị ghi đè, catalog được
  upsert lại. Thất bại sau các lần thử lại → thoát mã 1, API không
  khởi động trên schema dở dang.

## 5. Biến môi trường và hành vi thiếu cấu hình

Kiểm tra tập trung ở `resolveDbConfig` (`db-config.ts`), chạy trước
khi tạo store/listen trong `index.ts` và trước khi migrate trong
`migrate.ts`. Thông điệp lỗi chỉ nêu tên biến — không bao giờ echo
chuỗi kết nối hay mật khẩu.

| Biến | Thiếu/rỗng | Đặt sai |
|---|---|---|
| `NODE_ENV=production` + `DATABASE_URL` | **Từ chối khởi động**: API thoát mã ≠ 0; migrate thoát 1 thay vì skip thành công | Scheme không phải `postgres://`/`postgresql://` → từ chối, không echo giá trị |
| `DATABASE_URL` ngoài production | OK: `InMemoryStore` cục bộ, migrate skip (log cảnh báo) | Sai scheme vẫn từ chối (lỗi gõ không được lặng lẽ rơi về bộ nhớ) |
| `MONGO_URL` | OK kể cả production: sink mẫu trong bộ nhớ | Scheme không phải `mongodb://`/`mongodb+srv://` → API từ chối, không echo giá trị (migrate không kiểm tra MongoDB vì không kết nối tới nó) |
| `DB_SYNCHRONIZE` | OK (mặc định tắt) | `true`/`1`/`yes` → từ chối; giá trị lạ → từ chối; chỉ `false`/`0`/rỗng được nhận |
| `DB_POOL_*` | Mặc định an toàn (mục 1) | Sai → về mặc định, kẹp trong khoảng |

Worker đã tự thoát mã 1 khi thiếu `DATABASE_URL` từ trước; OTA-005
không đổi worker. Trước OTA-005, production thiếu `DATABASE_URL`
vẫn listen bằng kho bộ nhớ và migrate skip với mã 0 — khe hở này đã
đóng và có test hồi quy.
