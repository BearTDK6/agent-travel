# OTA-071 — Chốt bản phát hành FE + hạ phiên bản (rollback) (#72)

Checklist vận hành khi phát hành bản web mới và khi phải quay lại bản
trước. Nguyên tắc: **tắt cờ trước, hạ bản sau** — kill-switch qua
`SystemConfig` (DB, phục vụ ở `GET /api/v1/system-config`) có hiệu lực
ngay khi khách tải lại trang, không cần deploy lại; hạ phiên bản chỉ
là bước cuối khi bản mới hỏng thật.

## Cờ kill-switch (SystemConfig.featureFlags)

Ba cờ độc lập, mặc định seed: `hold=true`, `payment=false`,
`ticketing=false`. FE tôn trọng cả ba:

- `hold=false` → nút giữ chỗ bị khóa, hiện thông báo "Chưa mở bán giữ
  chỗ trực tuyến" kèm kênh hỗ trợ từ SystemConfig, và hàm giữ chỗ
  không gọi API tạo đơn. Khách vẫn tìm chuyến/xem giá được. API cũng
  chặn ở máy chủ (OTA-073): tạo đơn mới / book giữ chỗ mới trả
  `503 HOLD_NOT_ACCEPTING` kể cả gọi API trực tiếp; replay idempotency
  của đơn đã tạo, tra cứu, IPN/đối soát/hoàn của đơn cũ vẫn chạy.
- `payment=false` → không mở phiên thanh toán mới (kết quả đã ghi nhận
  trên máy chủ vẫn hiển thị, OTA-058). API cũng chặn ở máy chủ
  (OTA-074): tạo giao dịch thanh toán mới trả
  `503 PAYMENT_NOT_ACCEPTING`; reuse phiên `OPEN` cũ, IPN/đối
  soát/hoàn/`payment-status` của giao dịch cũ vẫn chạy.
- `ticketing=false` → không khởi tạo xuất vé. API cũng chặn ở máy chủ
  (OTA-074): claim xuất vé mới trả `503 TICKETING_NOT_ACCEPTING` và
  provider không bị gọi; replay/reconcile attempt cũ vẫn chạy.
  Diễn tập TC-42: docs/flagged-rollout-drill.md.

Payload SystemConfig hỏng/thiếu `featureFlags` thì FE fail-closed:
mọi cờ coi như tắt, không crash (chuẩn hóa từng trường trong
`normalizeSystemConfig`). Chỉ khi API không gọi được FE mới dùng mặc
định seed (giữ hành vi demo). Vì vậy **đừng dựa vào việc làm hỏng
payload để tắt cờ** — sửa đúng giá trị trong DB.

## Trước khi phát hành (chốt bản)

- [ ] Ghi lại bản đang chạy: commit/image tag hiện tại + mã bản dựng
      ở chân trang (nếu có, xem mục xác minh) và trạng thái ba cờ.
- [ ] Giữ nguyên bản build/image trước đó (không ghi đè tag đang chạy;
      tag bản mới riêng, ví dụ theo commit) để hạ phiên bản là đổi tag,
      không phải build lại lúc sự cố.
- [ ] Build FE với `VITE_BUILD_ID` là mã ngắn truy vết được (commit rút
      gọn hoặc số bản), ví dụ `VITE_BUILD_ID=abc1234`. Chân trang hiện
      "Bản dựng abc1234" chỉ khi biến này hợp lệ; không đặt thì không
      hiện gì (bản demo giữ nguyên).
- [ ] Chạy lint/typecheck/test/build web, ghi kết quả thật vào issue.
- [ ] Kiểm tra trang tĩnh: `index.html` title/meta không hard-code
      thương hiệu, không hứa thanh toán/vé điện tử khi cờ tương ứng
      đang tắt; `robots.txt` vẫn chặn `/api/` và `/health`.
- [ ] Kiểm tra link hỗ trợ/điều khoản: `supportContactUrl`/`termsUrl`
      trong SystemConfig là https thật (không credentials, không
      `.invalid`) thì mới hiện link; sai định dạng FE hiện text thường.
- [ ] Migration DB đi kèm (nếu có) chỉ **cộng thêm** (thêm bảng/cột
      nullable/index), tương thích ngược với bản FE/API trước — điều
      kiện tiên quyết để hạ phiên bản không cần đụng DB.

## Khi có sự cố — thứ tự tắt cờ

Tắt theo thứ tự tiền → vé → giữ chỗ, mỗi bước xác nhận trên trang thật
trước khi sang bước tiếp:

1. `payment=false` — ngừng mở phiên thu tiền mới trước tiên.
2. `ticketing=false` — ngừng khởi tạo xuất vé; đơn đã thu tiền chờ xử
   lý qua bàn hỗ trợ, không xuất vé tự động.
3. `hold=false` — ngừng nhận giữ chỗ mới; khách vẫn xem chuyến/giá và
   thấy kênh hỗ trợ.

Đơn đang dở (đã giữ/chưa rõ kết quả) không bị ảnh hưởng bởi việc tắt
cờ: khách vẫn tra cứu được, hệ thống vẫn đối soát; tuyệt đối không
hướng dẫn khách đặt lại.

## Hạ phiên bản FE (rollback)

1. Tắt cờ theo thứ tự trên nếu sự cố liên quan bán hàng/thu tiền.
2. Đổi web về image/build trước đã giữ (đổi tag rồi khởi động lại
   service `web`), không build lại từ mã nguồn trong lúc sự cố.
3. Cache: `index.html` phục vụ `Cache-Control: no-store` nên khách
   nhận shell mới ngay lần tải tiếp theo; assets có hash phục vụ
   `immutable` (OTA-070) — bản cũ tham chiếu hash cũ, bản mới hash mới,
   không cần xóa cache thủ công. Nếu khách còn tab cũ đang mở, chunk
   lazy có thể lỗi tải: hướng dẫn tải lại trang (đã có màn hình khôi
   phục cho chunk hỗ trợ nội bộ).
4. **Không rollback DB.** Migration chỉ cộng thêm nên bản cũ chạy được
   trên schema mới; cột/bảng thừa để lại, dọn sau bằng migration riêng
   khi đã ổn định. Không chạy migration ngược, không khôi phục backup
   chỉ vì hạ FE (backup/restore theo docs/restore-drill.md, chỉ khi dữ
   liệu hỏng thật).
5. API/worker chỉ hạ cùng FE khi bản phát hành đó đổi hợp đồng API;
   mặc định giữ nguyên để đơn đang dở tiếp tục đối soát.

## Xác minh bản đang chạy

- Chân trang hiện "Bản dựng …" khớp `VITE_BUILD_ID` của bản đích
  (nếu bản đó có đặt). Không thấy mã = bản build không đặt biến, đối
  chiếu bằng image tag/commit của service `web` trên máy chủ.
- Tải lại trang (không dùng bản cache của tab cũ) rồi kiểm tra:
  thương hiệu/kênh hỗ trợ đúng SystemConfig, ba cờ đúng trạng thái
  mong muốn (nút giữ chỗ mở/khóa đúng `hold`), link hỗ trợ + điều
  khoản bấm được và đúng đích https.
- `GET /api/v1/system-config` trả đúng `featureFlags` đã chốt; trang
  tĩnh (title/meta/robots) đúng bản đích.

## Kiểm tra sau rollback

- [ ] Trang tìm chuyến tải được, tìm thử một tuyến cho kết quả.
- [ ] Cờ: `hold`/`payment`/`ticketing` đúng trạng thái đã chốt sau sự
      cố (thường vẫn tắt cho tới khi có quyết định mở lại).
- [ ] Kênh hỗ trợ ở header/chân trang đúng, link (nếu có) mở đúng.
- [ ] Tra cứu một đơn cũ vẫn xem được trạng thái (không đặt lại).
- [ ] Ghi vào issue: thời điểm, bản trước/sau (commit + build id),
      trạng thái cờ, lý do hạ bản và việc cần làm trước khi phát hành
      lại.
