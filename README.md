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

## Demo sáng mai (company server, Docker)

Chỉ cần Docker + Docker Compose trên server, không cần cài Node/pnpm:

```bash
git pull
docker compose up --build -d
# mở http://<server>:3000
docker compose logs -f api worker   # xem log khi cần
```

- Web: cổng **3000** (đổi bằng `WEB_PORT` trong `.env`). API nội bộ cổng
  3001 (chỉ bind localhost trên server, web proxy `/api` cùng origin).
- Compose tự khởi động theo thứ tự: PostgreSQL/Redis/MongoDB (healthcheck)
  → API (tự chạy bước migrate/seed rồi mới listen) → worker → web.
- Kịch bản demo HAN→SGN (dữ liệu giả, ghi rõ trên UI): tìm HAN→SGN, chọn
  gói giá, nhập hành khách, giữ chỗ, tải lại trang xem đúng đơn; thử kịch
  bản đổi giá và mất phản hồi (UNKNOWN) nếu bản build đã có.
- Mặc định demo an toàn nội bộ: `PROVIDER_MODE=fake`, mật khẩu DB/secret
  chỉ là giá trị demo trong compose — đổi qua `.env` trước khi dùng thật.
- Dừng demo: `docker compose down` (thêm `-v` nếu muốn xóa dữ liệu demo).
