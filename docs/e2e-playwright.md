# E2E Playwright — luồng demo HAN→SGN (OTA-012, #13)

Tự động hóa luồng demo S0 bằng trình duyệt thật, trên desktop và
mobile, trong môi trường tách biệt hoàn toàn với dev/demo đang chạy.
Mục tiêu chính: phát hiện lỗi **chọn sai mã giá** (UI báo giá/giữ chỗ
cho gói khác gói khách đã bấm) — loại lỗi test unit/API không thấy.

## Chạy local

```bash
pnpm install --frozen-lockfile
pnpm --filter @ota/contracts build   # spec import fixture OTA-011 từ dist
pnpm build                           # API chạy từ dist, web chạy bản preview
pnpm exec playwright install chromium  # lần đầu; CI dùng --with-deps
# DB tách biệt cho e2e (ví dụ dùng Postgres của compose, DB riêng):
docker compose up -d postgres
docker compose exec postgres createdb -U ota ota_e2e || true
E2E_DATABASE_URL=postgres://ota:ota@localhost:5432/ota_e2e pnpm test:e2e
```

Chỉ một project: `pnpm test:e2e --project=mobile` (hoặc `desktop`).
Xem trace khi fail: `pnpm exec playwright show-trace <test-results/.../trace.zip>`
(nhớ lọc trace trước nếu định chia sẻ — xem mục dưới).

## Môi trường tách biệt

`playwright.config.ts` tự dựng và tự tắt hai server, không dùng lại
server đang chạy (`reuseExistingServer: false`):

- **API + worker**: migrate/seed idempotent rồi
  `node apps/api/dist/index.js` + `node apps/worker/dist/index.js`,
  cổng API `E2E_API_PORT` (mặc định 3101), `PROVIDER_MODE=fake`,
  `NODE_ENV=test`, `MONGO_URL` ép rỗng. Cần Postgres thật qua biến
  riêng `E2E_DATABASE_URL`: Book chỉ xếp lệnh giữ chỗ (đơn
  `PENDING`), worker rút outbox mới tới `HELD` — store in-memory
  của API không bao giờ tới `HELD`. Biến riêng (không dùng
  `DATABASE_URL`) để e2e không bao giờ ghi nhầm DB dev/demo; CI dùng
  service container `postgres:16` dùng-một-lần. Không đặt vé/thu
  tiền thật được vì provider là fake.
- **Web**: `vite preview` bản build production trong `apps/web`,
  cổng `E2E_WEB_PORT` (mặc định 4173), proxy `/api` tới API e2e qua
  biến `VITE_API_PROXY_TARGET` (mặc định dev vẫn `localhost:3001`).

Đổi cổng khi chạy song song nhiều checkout:
`E2E_API_PORT=3201 E2E_WEB_PORT=4273 pnpm test:e2e`.
Múi giờ trình duyệt ghim `Asia/Ho_Chi_Minh`, locale `vi-VN` để giờ
bay trên DOM khớp offset `+07:00` của API trên mọi máy CI.

## Spec kiểm chứng gì (`e2e/demo-flow.spec.ts`)

Một luồng duy nhất, chạy ở cả hai project (Desktop Chrome + Pixel 7):

1. Mở trang, tìm HAN→SGN ngày bay +7 ngày, kịch bản `success`,
   1 người lớn (mặc định UI).
2. Chọn gói **không phải gói đầu**: gói cuối của chuyến thứ hai
   trong response search. Ghi lại `packageId`/hạng/tổng tiền của gói
   đó từ API, và xác nhận thẻ gói trên DOM (tên gói + hạng + tổng
   tiền) đúng là gói sắp bấm.
3. Chặn request `POST /api/v1/flight-quotes`: `packageId`/`offerId`/
   `searchId` gửi đi phải khớp gói đã chọn; quote trả về phải
   `ACTIVE`, đúng tổng tiền search và đúng `selectedPackage`.
4. Nhập hành khách/liên hệ giả từ fixture OTA-011
   (`packages/contracts` fixtures, email `example.com`), rà soát
   cuối hiển thị đúng gói + tổng tiền quote, tick đồng ý, giữ chỗ.
5. Book trả `202 PENDING`, màn đơn poll tới `HELD` + mã giữ chỗ,
   tổng tiền đơn = tổng quote, đúng
   **một** request Book; tải lại trang (hash `#/don-hang/<id>`) vẫn
   thấy đơn `HELD` và không phát sinh Book thứ hai.

Selector ưu tiên role/label thật của UI; không thêm `data-testid`
nào (chỉ dùng class cấu trúc sẵn có `article.card.offer`/`.package`
để định vị thẻ gói, kèm kiểm chứng nội dung hiển thị).

## Bằng chứng và lọc dữ liệu nhạy cảm

- `trace: retain-on-failure`; screenshot/video tắt — trace là bằng
  chứng chính, ít artefact thì ít chỗ rò dữ liệu.
- Dữ liệu test 100% giả (fixture OTA-011); không secret/PNR/OTP thật.
  Dù vậy trace vẫn ghi header `cookie`/`x-csrf-token` và body
  `csrfToken` của phiên guest, nên **trước khi upload/chia sẻ phải
  lọc**: `python3 scripts/redact-trace.py test-results`.
  Script che giá trị cookie/Set-Cookie/x-csrf-token/authorization/
  token-like trong mọi entry text của zip (kể cả JSON đã escape
  trong body), giữ nguyên tên/thứ tự entry để vẫn mở được bằng
  `playwright show-trace`. Entry nhị phân giữ nguyên byte.
- Test của script: `python3 scripts/test_redact_trace.py` — zip tổng
  hợp chứa secret giả ở mọi dạng đã hứa che; khẳng định không còn
  secret, nội dung không nhạy cảm nguyên vẹn, zip vẫn đọc được.
- CI (job `e2e` trong `.github/workflows/ci.yml`): build, cài
  Chromium, chạy test redactor, chạy `pnpm test:e2e`; khi fail mới
  lọc trace rồi upload `test-results` đã lọc, retention 7 ngày.
  Nếu bước lọc fail thì **không** upload artefact chưa lọc.

## Giới hạn

- Chỉ kịch bản `success` một chiều HAN→SGN, 1 người lớn. Đổi giá,
  mất phản hồi, hết chỗ… đã có test API/worker riêng; mở rộng e2e
  cho các kịch bản đó là việc sau, không nằm trong OTA-012.
- Chạy từ bản build (`dist` + preview) nên phải `pnpm build` trước;
  sửa code mà không build lại thì e2e kiểm chứng bản cũ.
- Spec/config e2e được typecheck qua `tsconfig.e2e.json` (script
  `pnpm typecheck` ở gốc chạy thêm config này; cần dist của
  `@ota/contracts` cho fixture OTA-011).
- Mobile là viewport/thiết bị giả lập Pixel 7 trên Chromium, không
  phải máy thật/Safari.
- Trace đã lọc vẫn chứa nội dung trang/request với dữ liệu test giả
  (tên hành khách mẫu, email example.com, mã giữ chỗ fake) — chỉ
  chia sẻ trong đội, không đăng công khai.
