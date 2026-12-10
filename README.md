# Muse Travel — OTA vé máy bay nội địa

Sản phẩm OTA vé máy bay nội địa Việt Nam (VND, guest checkout). Mốc hiện tại:
**S0 — demo dữ liệu giả** HAN→SGN bằng `FakeFlightProvider`. Chưa đặt vé thật,
chưa thu tiền, chưa xuất vé; thanh toán/xuất vé tắt qua feature flag.

Cấu hình thương hiệu/vận hành không hard-code: lưu ở bảng `SystemConfig`
(PostgreSQL), FE lấy qua `GET /api/v1/system-config`, mặc định seed là Muse
("Muse Travel"). Scaffold hiện trả mặc định seed từ `packages/contracts`;
nối DB ở OTA-004/OTA-005.

## Kiến trúc (pnpm workspace)

| Thư mục | Vai trò |
|---|---|
| `apps/web` | Vite + React + TypeScript, UI khách hàng (mobile-first) |
| `apps/api` | Express + TypeScript, API `/api/v1` (health, system-config; mở rộng theo OTA-003) |
| `apps/worker` | Process riêng: outbox/hold/sync (scaffold, triển khai OTA-005/OTA-029) |
| `packages/contracts` | Type dùng chung FE/BE, gồm `SystemConfig` + mặc định Muse |

Hạ tầng local qua Docker Compose: PostgreSQL (nguồn sự thật đơn hàng),
Redis (phiên tìm kiếm/OTP), MongoDB (mẫu lỗi kỹ thuật đã lọc).

Phiên bản đã cài và kiểm chứng trên máy dev: Node 24, pnpm 12.28.0,
React/ReactDOM 19.3.1, Vite 8.4.2, TypeScript 6.0.3 (bản 7.0.2 chưa tương thích peer của typescript-eslint 8.75.0, yêu cầu <6.1), Express 5.3.0,
Vitest 5.1.2, ESLint 10.16.0.

## Chạy local

```bash
cp .env.example .env          # giá trị giả local, không secret thật
docker compose up -d          # postgres + redis + mongo (bind localhost)
pnpm install --frozen-lockfile
pnpm build                    # contracts phải build trước api/web
pnpm dev                      # web :5173, api :3001, worker
```

Kiểm tra nhanh: `curl http://localhost:3001/health` và
`curl http://localhost:3001/api/v1/system-config`.

## Lệnh chất lượng

```bash
pnpm lint        # ESLint toàn workspace
pnpm typecheck   # tsc --noEmit từng package
pnpm test        # Vitest từng package
pnpm build       # build web/api/worker/contracts
```

CI (`.github/workflows/ci.yml`) chạy đúng các lệnh trên với
`pnpm install --frozen-lockfile`, provider luôn `fake`, không khóa sản xuất.

## Demo cho sếp (company server, Docker) — runbook

> **Dữ liệu giả lập 100%** (`PROVIDER_MODE=fake`, FakeFlightProvider):
> không đặt vé thật, không thu tiền, không xuất vé. Dùng hành khách mẫu,
> không nhập thông tin khách thật vào bản demo.

### Yêu cầu trên server

- Docker Engine + **Docker Compose v2** (kiểm tra: `docker compose version`;
  lệnh cũ `docker-compose` v1 không dùng được).
- Không cần cài Node/pnpm trên server — mọi thứ build trong Docker.
- Server cần **ra được internet lần build đầu** để pull image nền
  (`node:24-alpine`, `nginx:1.27-alpine`, `postgres:16-alpine`,
  `redis:7-alpine`, `mongo:7`) và tải package npm. Các lần build sau dùng
  cache nên nhanh hơn nhiều.
- Cổng **3000** trống trên server (đổi bằng `WEB_PORT` trong `.env` nếu bận).

### Chạy demo

```bash
git pull
docker compose up --build -d     # lần đầu build + pull image: vài phút
docker compose ps                # chờ cả 6 service "healthy"/"running"
```

Mở trình duyệt:

- Ngay trên server: <http://localhost:3000>
- Từ máy khác trong LAN: `http://<IP-của-server>:3000` (web bind
  `0.0.0.0:3000` nên truy cập được từ máy khác; nhớ mở firewall cổng 3000
  trên server nếu có). API (3001) và DB/Redis/Mongo chỉ bind localhost —
  trình duyệt gọi API qua web cùng origin (`/api/...`), không cần mở thêm cổng.

Kiểm tra nhanh từ terminal trên server:

```bash
curl http://localhost:3000/health        # {"status":"ok","providerMode":"fake"}
curl http://localhost:3001/health        # API trực tiếp (chỉ trên server)
docker compose logs -f api worker web    # xem log khi cần (Ctrl+C để thoát)
```

Thứ tự khởi động tự động: PostgreSQL/Redis/MongoDB (chờ healthcheck) →
API (tự chạy migrate/seed rồi mới listen) → worker → web. Không cần chạy
lệnh migrate/seed thủ công. Mọi service có `restart: unless-stopped` nên
server reboot xong demo tự lên lại (Docker service phải bật autostart).

### Kịch bản demo từng bước (HAN → SGN, dữ liệu giả)

1. Mở `http://<server>:3000`, chỉ rõ nhãn dữ liệu giả/demo trên UI và
   thương hiệu lấy từ cấu hình hệ thống (SystemConfig).
2. Tìm chuyến **một chiều HAN → SGN**, chọn ngày bay, 1 người lớn (ADT).
3. Xem danh sách gói giá (giá tổng VND do BE tính, tách phí dịch vụ),
   chọn 1 gói.
4. Nhập hành khách mẫu (vd họ tên mẫu + SĐT/email mẫu), xác nhận thông tin.
5. Bấm giữ chỗ → đơn chuyển trạng thái **HELD**, hiển thị mã đơn + hạn giữ.
6. **Tải lại trang (F5)** → vẫn thấy đúng đơn HELD (dữ liệu nằm ở DB,
   không mất khi reload).
7. Kịch bản **đổi giá**: chọn gói/kịch bản giá thay đổi lúc giữ chỗ → hệ
   thống báo giá mới và yêu cầu xác nhận lại, không tự giữ theo giá cũ.
8. Kịch bản **mất phản hồi (UNKNOWN)**: mô phỏng nhà cung cấp không phản
   hồi khi giữ chỗ → đơn ở trạng thái `UNKNOWN`, hệ thống không đoán mã
   đặt chỗ (PNR) và không gửi lại lệnh giữ chỗ trùng; chờ đối soát.
9. Kết luận: thanh toán/xuất vé đang tắt (feature flag) — bước tiếp theo
   sau demo mới nối nhà cung cấp thật.

> Nếu bản build trên server chưa có đủ bước 2–8 (tùy tiến độ dev lúc pull),
> demo phần đã có và nói rõ phần còn lại đang làm — đừng hứa tính năng
> chưa thấy trên màn hình.

### Reset dữ liệu demo

```bash
docker compose down        # dừng, GIỮ dữ liệu (đơn demo còn nguyên)
docker compose down -v     # dừng + XÓA volume: lần up sau là dữ liệu sạch
docker compose up --build -d
```

Dùng `down -v` trước buổi demo nếu muốn bắt đầu từ trạng thái sạch, và
bắt buộc dùng khi đã đổi mật khẩu/DB Postgres trong `.env` sau lần chạy
đầu (Postgres giữ credential cũ trong volume, API sẽ không đăng nhập được).

### Lỗi thường gặp

| Triệu chứng | Cách xử lý |
|---|---|
| `port is already allocated` / cổng 3000 bận | Đổi cổng: tạo `.env` với `WEB_PORT=3002` rồi `docker compose up -d`, mở `http://<server>:3002`. Hoặc tìm process đang chiếm cổng (`ss -ltnp | grep 3000`). |
| Build lần đầu rất lâu | Bình thường: pull 5 image + `pnpm install`. Chờ xong, đừng Ctrl+C giữa chừng. Lần sau cache giúp rebuild nhanh; chỉ khi `pnpm-lock.yaml` đổi mới install lại. |
| `docker compose: command not found` / `unknown command` | Server chỉ có Docker CLI, thiếu Compose plugin v2. Cài `docker-compose-plugin` (hoặc Docker Desktop trên Windows/macOS) rồi chạy lại. |
| Web mở được nhưng API lỗi 502 | `docker compose ps` xem `api` có healthy không; `docker compose logs api`. Thường do API chưa migrate xong — chờ thêm ~30 giây rồi tải lại trang. |
| `api` restart liên tục, log lỗi kết nối DB | Hay gặp khi đổi `POSTGRES_*` mà chưa reset volume: `docker compose down -v && docker compose up --build -d`. |
| Máy khác trong LAN không mở được `:3000` | Kiểm tra IP server đúng chưa, firewall server đã mở cổng 3000 chưa, và hai máy có cùng mạng/VLAN không. Thử ngay trên server bằng `curl http://localhost:3000/health` để tách lỗi app vs lỗi mạng. |
| Pull image lỗi mạng/proxy | Server công ty có proxy thì cấu hình proxy cho Docker daemon (`~/.docker/config.json` hoặc systemd drop-in `HTTP_PROXY`/`HTTPS_PROXY`) rồi build lại. |

### Bảo mật demo

- Mặc định trong compose (mật khẩu DB, `SESSION_SECRET`) chỉ là giá trị
  demo nội bộ. Trước khi đưa ra ngoài mạng nội bộ hoặc dùng thật: đặt
  giá trị thật qua `.env` (xem `.env.example`), không commit `.env`.
- Web bind mọi interface để demo trong LAN; đừng publish cổng 3000 ra
  internet khi còn dùng secret mặc định.
