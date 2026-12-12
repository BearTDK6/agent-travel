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
MongoDB (mẫu lỗi kỹ thuật đã lọc). Không có Redis: chưa code path nào dùng (#133).

Hợp đồng API lõi (OTA-003): [`docs/openapi.json`](docs/openapi.json) mô tả
luồng phiên → cấu hình → danh mục → tìm chuyến → báo giá → đơn → giữ chỗ;
[`docs/state-dictionary.md`](docs/state-dictionary.md) là từ điển trạng thái
search/quote/order dùng chung FE/BE. Kiểu TypeScript ở `packages/contracts`;
test `apps/api/test/openapi-contract.test.ts` giữ spec, contracts và route
thật khớp nhau.

Phiên bản đã cài và kiểm chứng trên máy dev: Node 24, pnpm 12.28.0,
React/ReactDOM 19.3.1, Vite 8.4.2, TypeScript 6.0.3 (bản 7.0.2 chưa tương thích peer của typescript-eslint 8.75.0, yêu cầu <6.1), Express 5.3.0,
Vitest 5.1.2, ESLint 10.16.0.

## Chạy local

```bash
cp .env.example .env          # giá trị giả local, không secret thật
# CHỈ dựng hạ tầng dữ liệu: `docker compose up -d` (không kèm tên service)
# sẽ dựng cả api/web trong Docker, api đó chiếm cổng 3001 và đụng
# `pnpm dev` ở bước dưới.
docker compose up -d postgres mongo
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
`pnpm install --frozen-lockfile`, provider luôn `fake`, không khóa sản xuất;
kèm job `docker` validate `docker-compose.yml` + build cả 3 Dockerfile và
kiểm tra cú pháp `scripts/*.sh`. CI chạy trên `main`, branch `dev*`/`qa*`,
pull request, và bấm chạy tay được ở tab Actions (`workflow_dispatch`).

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
  `mongo:7`) và tải package npm. Các lần build sau dùng
  cache nên nhanh hơn nhiều.
- Cổng **3000** trống trên server (đổi bằng `WEB_PORT` trong `.env` nếu bận).

### Lấy code + đối chiếu commit

Lần đầu trên server (chưa có thư mục project):

```bash
git clone https://github.com/BearTDK6/agent-travel.git
cd agent-travel
```

Đã clone từ trước thì cập nhật: `git pull` (đang ở branch `main`).

Trước buổi demo, **đối chiếu commit đang chạy với hash đã chốt** (PM/
coordinator thông báo hash bản demo; `main` còn thay đổi trong đêm nên
đừng tự đoán):

```bash
git rev-parse --short HEAD       # so với hash bản demo đã chốt
git log -1 --oneline             # xem tiêu đề commit cho chắc
```

Hash không khớp thì `git pull` lại (hoặc `git checkout <hash-đã-chốt>`
nếu được chỉ định đúng commit đó) rồi mới build — tránh demo nhầm bản cũ.

> **Khuyến nghị: build thử tối hôm trước để hâm nóng cache.** Chạy trọn
> `docker compose up --build -d` + kiểm tra sức khỏe (mục dưới) vào tối
> hôm trước: image nền và package npm được pull/build sẵn, sáng hôm sau
> nếu có pull thêm code thì Docker chỉ build lại layer thay đổi nên
> nhanh hơn nhiều, và lỗi mạng/proxy/cổng bận được phát hiện sớm thay vì
> ngay trước giờ demo. Build thử xong có thể để stack chạy luôn
> (`restart: unless-stopped`) hoặc `docker compose down` (giữ volume).

### Chạy demo

```bash
docker compose up --build -d     # lần đầu build + pull image: vài phút
docker compose ps                # chờ cả 5 service "healthy"/"running" (postgres, mongo, api, worker, web — không Redis, #133)
scripts/smoke-demo.sh            # chờ web :3000 + api :3001/health, in PASS/FAIL
```

Mở trình duyệt:

- Ngay trên server: <http://localhost:3000>
- Từ máy khác trong LAN: `http://<IP-của-server>:3000` (web bind
  `0.0.0.0:3000` nên truy cập được từ máy khác; nhớ mở firewall cổng 3000
  trên server nếu có). API (3001) và DB/Mongo chỉ bind localhost —
  trình duyệt gọi API qua web cùng origin (`/api/...`), không cần mở thêm cổng.

Kiểm tra nhanh từ terminal trên server:

```bash
curl http://localhost:3000/health        # {"status":"ok","providerMode":"fake"}
curl http://localhost:3001/health        # API trực tiếp (chỉ trên server)
curl http://localhost:3001/ready         # readiness: 200 khi DB trả lời, 503 khi không
# Cấu hình thương hiệu/vận hành FE đang dùng (qua web cùng origin):
curl http://localhost:3000/api/v1/system-config
docker compose logs -f api worker web    # xem log khi cần (Ctrl+C để thoát)
```

`scripts/smoke-demo.sh` chờ tối đa 120 giây cho cả web lẫn API rồi in
`PASS`/`FAIL` kèm endpoint lỗi (exit code 0/1); đổi cổng thì truyền
`WEB_PORT=3002 scripts/smoke-demo.sh` hoặc `--web-port 3002`. Chỉ mở
trình duyệt demo khi smoke báo `PASS`.

Thứ tự khởi động tự động: PostgreSQL/MongoDB (chờ healthcheck) →
API (tự chạy migrate/seed rồi mới listen; healthcheck dùng `GET /ready`
— 503 khi Postgres không trả lời, còn `GET /health` chỉ là liveness) →
worker → web. Không cần chạy
lệnh migrate/seed thủ công. Mọi service có `restart: unless-stopped` nên
server reboot xong demo tự lên lại (Docker service phải bật autostart).

### Dữ liệu mẫu dùng khi demo

| Trường | Giá trị mẫu |
|---|---|
| Hành trình | Một chiều **HAN → SGN**, ngày bay mặc định UI chọn sẵn (+7 ngày), 1 người lớn (ADT) |
| Hành khách | Họ `NGUYEN`, tên đệm và tên `VAN A`, ngày sinh `01/01/1990` |
| Liên hệ | `NGUYEN VAN A`, email `demo@example.com`, SĐT `0900000000` |

Chỉ dùng dữ liệu mẫu như trên — không nhập thông tin khách thật.

### Chọn kịch bản giả lập trên UI

Ngay ở màn hình tìm chuyến có khung **"Kịch bản demo (dành cho buổi
trình diễn)"** với 3 lựa chọn radio: **Thành công** (mặc định),
**Đổi giá**, **Mất phản hồi**. Kịch bản được gửi kèm lúc tìm chuyến nên
phải **chọn trước khi bấm "Tìm chuyến"**; muốn demo kịch bản khác thì
quay lại màn hình tìm chuyến, chọn lại rồi tìm chuyến mới (không đổi
được giữa chừng cho đơn đang làm).

### Kịch bản demo từng bước (HAN → SGN, dữ liệu giả)

1. Mở `http://<server>:3000`, chỉ rõ nhãn dữ liệu giả/demo trên UI và
   thương hiệu lấy từ cấu hình hệ thống (SystemConfig).
2. Để kịch bản **Thành công**, tìm chuyến **một chiều HAN → SGN**,
   ngày bay mặc định, 1 người lớn (ADT).
3. Xem danh sách gói giá (giá tổng VND do BE tính, tách phí dịch vụ),
   chọn 1 gói.
4. Nhập hành khách + liên hệ theo bảng dữ liệu mẫu ở trên, tick chấp
   thuận điều khoản.
5. Bấm giữ chỗ → đơn chuyển trạng thái **HELD**, hiển thị mã giữ chỗ +
   hạn giữ/thanh toán.
6. **Tải lại trang (F5)** → vẫn thấy đúng đơn HELD (dữ liệu nằm ở DB,
   không mất khi reload).
7. Kịch bản **Đổi giá**: quay lại tìm chuyến, chọn radio **Đổi giá**
   rồi tìm chuyến và chọn gói như thường → khi lấy báo giá, hệ thống
   báo **giá đã thay đổi** và yêu cầu xác nhận giá mới, không tự giữ
   theo giá cũ. Bấm xác nhận giá mới rồi đi tiếp tới HELD.
8. Kịch bản **Mất phản hồi (UNKNOWN)**: quay lại tìm chuyến, chọn radio
   **Mất phản hồi**, đi hết luồng tới giữ chỗ → đơn vào trạng thái
   **UNKNOWN** ("Đang kiểm tra đặt chỗ, vui lòng không đặt lại"): hệ
   thống không đoán mã đặt chỗ (PNR), không gửi lại lệnh giữ chỗ trùng,
   mà **đối soát tự động và sau khoảng 5 giây đơn tự chuyển sang HELD**
   ngay trên màn hình (UI tự cập nhật, không cần F5, không chờ vô hạn).
   Cứ để yên màn hình đơn trong lúc chờ; nếu quá ~30 giây vẫn UNKNOWN
   thì mới kiểm tra `docker compose logs api worker`.
9. Kết luận: thanh toán/xuất vé đang tắt (feature flag) — bước tiếp theo
   sau demo mới nối nhà cung cấp thật.

### Reset phía trình duyệt (bắt đầu lại sạch)

Đơn demo gắn với phiên trình duyệt (cookie) và đường link đơn
(`#/don-hang/...`), nên muốn diễn lại từ đầu như khách mới:

- Cách nhanh nhất: mở **cửa sổ ẩn danh/riêng tư** (Incognito/Private)
  và vào lại `http://<server>:3000` — phiên mới hoàn toàn, đóng cửa sổ
  là sạch.
- Hoặc xóa cookie/dữ liệu trang cho địa chỉ demo trong cài đặt trình
  duyệt, đóng tab cũ rồi mở lại trang chủ (bỏ phần `#/don-hang/...`
  trên thanh địa chỉ).
- Lưu ý: reset trình duyệt **không** xóa đơn trong DB — đơn cũ vẫn còn
  phía server. Muốn xóa sạch cả dữ liệu demo thì dùng mục "Reset dữ
  liệu demo" bên dưới.

> Nếu bản build trên server chưa có đủ bước 2–8 (tùy tiến độ dev lúc pull),
> demo phần đã có và nói rõ phần còn lại đang làm — đừng hứa tính năng
> chưa thấy trên màn hình.

### Reset dữ liệu demo

```bash
docker compose down        # dừng, GIỮ dữ liệu (đơn demo còn nguyên)
docker compose down -v     # dừng + XÓA volume: lần up sau là dữ liệu sạch
docker compose up --build -d
```

Hoặc một lệnh kèm xác nhận an toàn + chờ smoke PASS:
`scripts/reset-demo.sh` (gõ `reset` để xác nhận, hoặc `--yes` để bỏ qua
hỏi; script cảnh báo rõ việc xóa volume trước khi chạy).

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
