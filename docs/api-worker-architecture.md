# Kiến trúc API + worker (OTA-004, #5)

Biên bản chốt kiến trúc khởi tạo API/worker và cách nghiệm thu được kiểm
chứng. Phạm vi: S0 demo fake HAN→SGN và các sprint đã xây trên nền này.

## Cấu trúc

| Thành phần | Vị trí | Vai trò |
| --- | --- | --- |
| API | `apps/api` (Express 5) | Route handler trong `src/app.ts` đóng vai controller: nhận DTO, xác thực tường minh, gọi `Store`, trả JSON theo contracts |
| Worker | `apps/worker` | Xử lý outbox giữ chỗ/thông báo/OTP, đối soát, dọn dữ liệu hết hạn; không mở cổng HTTP |
| Module dùng chung | `packages/contracts` (`@ota/contracts`) | Một nguồn sự thật cho DTO/kiểu trạng thái: API, worker và web cùng import; worker dùng `TripDirection`/`OrderLegStatus` qua alias `LegDirection`/`LegStatus` trong `apps/worker/src/legs.ts` |
| Lưu trữ | `apps/api/src/store.ts` | Interface `Store` với hai bản cài: `PgStore` (PostgreSQL, SQL tường minh, transaction + row lock cho đường tiền) và `InMemoryStore` (test/demo không DB) |

## Xử lý lỗi tập trung

Mọi lỗi rời API dưới dạng `{ code, message, traceId, action, retryable }`
(`ApiError` trong contracts):

- Handler chủ động trả lỗi qua helper `fail()`/`badRequest()` trong
  `app.ts`; lỗi nghiệp vụ từ store ném `StoreError` và được `wrap()`
  chuyển thành cùng một shape.
- Middleware cuối chuỗi bắt phần còn lại: JSON hỏng → 400
  `VALIDATION_ERROR`, body quá lớn → 413 `PAYLOAD_TOO_LARGE`, route không
  tồn tại → 404 `NOT_FOUND`, lỗi không lường trước → 500
  `INTERNAL_ERROR` (không lộ stack/HTML mặc định của Express).
- `traceId` trong body trùng header `x-trace-id` và dòng access log của
  cùng request (OTA-027), để tra cứu sự cố mà không cần dữ liệu khách.

## Xác thực DTO

DTO lồng (vd `POST /api/v1/orders` với `passengers[]` + `contact`) được
xác thực tường minh từng tầng trong handler: kiểu dữ liệu, enum
ADT/CHD/INF, ngày sinh khớp loại khách tại ngày bay, liên kết em bé–
người lớn, email/điện thoại liên hệ. Sai ở bất kỳ tầng nào → 400
`VALIDATION_ERROR` kèm `traceId`, không ghi gì vào store. Trường lạ
trong body bị bỏ qua có chủ đích (OTA-028: giá do máy chủ quyết, client
gửi kèm tổng tiền cũng không được dùng).

## Lệch so với mô tả gốc và lý do

Issue gốc nêu "Express, routing-controllers, cấu hình kiểu dữ liệu".
Thực tế đã triển khai: Express + handler tường minh + contracts dùng
chung, **không** dùng routing-controllers (và không ORM). Lý do giữ
nguyên: validate tường minh đã qua nhiều vòng QA đối kháng (CSRF,
idempotency, chống trùng Book/thanh toán, fail-closed cấu hình); thêm
framework decorator lúc này đổi toàn bộ bề mặt handler mà không thêm
hành vi nghiệm thu nào, rủi ro hồi quy cao hơn lợi ích. Nghiệm thu
OTA-004 vì vậy theo hành vi: build chạy được controller nhận DTO lồng,
xác thực, ghi DB, trả `traceId` khi lỗi — kiểm chứng bằng
`apps/api/test/ota004-controller.test.ts` và toàn bộ test suite.

## Kiểm chứng

- `apps/api/test/ota004-controller.test.ts`: DTO lồng hợp lệ → 201 +
  đọc lại được từ store; 7 khuyết tật ở tầng lồng → 400 + `traceId`
  khớp header, không ghi; JSON hỏng/route lạ → lỗi tập trung kèm
  `traceId`.
- Worker biên dịch với `@ota/contracts` (type-only import, không thêm
  phụ thuộc runtime); Dockerfile worker đã build contracts trước worker.
- Docker/compose không chạy được trên VM của đội agent (thiếu plugin/
  không pull được image) — kiểm chứng compose thật thuộc #78 trên
  company server.
