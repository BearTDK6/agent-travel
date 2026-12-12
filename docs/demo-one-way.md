# OTA-010 — Demo một chiều HAN→SGN bằng dữ liệu giả (biên bản nghiệm thu)

Issue: [#11](https://github.com/BearTDK6/agent-travel/issues/11) · Sprint S0 · Phụ thuộc OTA-006/008/009 (đã đóng).

## Điều kiện nghiệm thu

1. Từ HAN đến SGN tạo đúng một đơn giả, tải lại vẫn xem được trong cùng phiên.
2. Đính kèm bằng chứng kiểm thử hoặc biên bản duyệt đã loại dữ liệu nhạy cảm.

## Hành trình đã nối

Tìm chuyến (mặc định HAN → SGN, một chiều) → chọn chuyến/gói cước → báo giá →
nhập khách + rà soát cuối → giữ chỗ → màn đơn tại hash `#/don-hang/<orderId>`.
Thương hiệu/phí/kênh hỗ trợ đọc từ `SystemConfig` qua
`GET /api/v1/system-config` (không hard-code); giá tổng do BE tính.
Toàn bộ là `FakeFlightProvider` + dữ liệu giả: không đặt vé thật, không thu
tiền thật, không xuất vé thật, không gọi BGT production.

Chống tạo trùng "đúng một đơn":

- Checkout giữ `Idempotency-Key` ổn định cho create-order và book trong một
  mount, khóa nút trong lúc gửi, và tái dùng `createdOrderId` khi retry —
  double-click/retry gửi cùng key nên server replay cùng một đơn.
- API chống trùng theo key + nội dung; key khác trên cùng quote bị
  `409 QUOTE_ALREADY_USED`; double book chỉ sinh một hold command và một
  event `BOOK_INITIATED` (chi tiết: `docs/duplicate-protection.md`, OTA-029).

Tải lại trong cùng phiên:

- Sau giữ chỗ, FE ghi `orderId` vào hash `#/don-hang/<orderId>`; tải lại
  trang khôi phục đúng màn đơn từ hash đó.
- Màn đơn chỉ `GET /api/v1/orders/:orderId` theo cookie phiên khách —
  reload/poll không gửi lại create/book. Phiên khác đọc đơn này nhận 404.

## Bằng chứng kiểm thử (đã làm sạch)

- `apps/api/test/demo-one-way.test.ts` — hồi quy end-to-end fake/in-memory:
  session → search HAN→SGN (mọi offer `OW`, đúng HAN→SGN) → quote →
  double-submit tạo đơn song song cùng key + retry → cùng một `orderId`;
  key khác cùng quote → `409 QUOTE_ALREADY_USED`; double book → đúng một
  hold command, event đúng `[ORDER_CREATED, BOOK_INITIATED]` và event log
  không chứa PII; GET lại đơn bằng cùng cookie phiên (mô phỏng tải lại)
  vẫn 200 đúng đơn HAN→SGN, đọc lại không sinh thêm command/event; phiên
  khác → 404. Khách trong test là dữ liệu giả (`example.com`).
- `apps/web/test/demo-one-way.test.ts` — mặc định HAN→SGN; checkout tái
  dùng key/`createdOrderId` khi retry và khóa nút khi đang gửi; hash
  `#/don-hang/<orderId>` khôi phục màn đơn sau reload và màn đơn chỉ đọc
  (không `createOrder`/`bookOrder`).
- Kịch bản trình bày tay: `docs/demo-script.md`.

Chạy lại: `pnpm --filter @ota/api test` và `pnpm --filter @ota/web test`
(hoặc `vitest run test/demo-one-way.test.ts` trong từng package).

## Giới hạn chưa chứng minh ở biên bản này

- Test API dùng `InMemoryStore`; đường PostgreSQL + worker tới `HELD` được
  chứng minh ở các lượt QA tích hợp trước và CI, không lặp lại tại đây.
- `docker compose up` thật + trình duyệt thật trên company server vẫn chờ
  Nguyen (issue #78); VM dev không chạy được Docker/compose.
- Reload ngay giữa lúc create-order chưa có phản hồi (chưa biết `orderId`)
  không khôi phục được đơn từ FE; acceptance ở đây là tải lại sau khi đã
  vào màn đơn trong cùng phiên.
