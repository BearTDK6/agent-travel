# Bàn hỗ trợ nội bộ (OTA-042, #43)

Backend cho nhân viên hỗ trợ tra cứu và xử lý đơn: tìm đơn, nhận việc
(claim), ghi chú, đồng bộ lại trạng thái từ hãng (sync), trả việc
(release). Giao diện console FE là OTA sau; tài liệu này là hợp đồng API.

## Xác thực nhân viên

- Header `Authorization: Bearer <token>` cho mọi endpoint `/api/v1/support/*`
  (không dùng cookie khách, nên không cần CSRF).
- Danh sách nhân viên cấu hình qua biến môi trường `SUPPORT_STAFF`,
  dạng `id:role:token` ngăn cách bằng dấu phẩy, role là `support` hoặc
  `support_lead`. Ví dụ (token giả): `lead1:support_lead:<token-dai>,agent1:support:<token-dai>`.
- Token tối thiểu 16 ký tự, lấy từ kho bí mật, không commit vào repo.
  So sánh token bằng bản băm sha256 + `timingSafeEqual`.
- Chưa cấu hình hoặc cấu hình sai → `503 SUPPORT_NOT_CONFIGURED`
  (fail closed: bàn hỗ trợ tắt hẳn). Thiếu/sai token → `401 SUPPORT_UNAUTHORIZED`.

## Endpoint

| Việc | Endpoint | Ghi chú |
|---|---|---|
| Tìm đơn | `GET /api/v1/support/orders?code=&status=&assignee=&createdFrom=&createdTo=` | Cần ≥1 tiêu chí, tối đa 50 kết quả, mới nhất trước |
| Xem đơn | `GET /api/v1/support/orders/:orderId` | Chi tiết đã che + ghi chú |
| Nhận việc | `POST /api/v1/support/orders/:orderId/claim` | Xem quy tắc claim bên dưới |
| Trả việc | `POST /api/v1/support/orders/:orderId/release` | Người phụ trách hoặc trưởng ca |
| Ghi chú | `POST /api/v1/support/orders/:orderId/notes` `{body}` | 1..2000 ký tự, người phụ trách hoặc trưởng ca |
| Đồng bộ | `POST /api/v1/support/orders/:orderId/sync` | Xếp hàng đọc lại từ hãng (OTA-031), chống trùng khi đang chờ |

Tiêu chí tìm kiếm được phép **chỉ** gồm: `code` (khớp đúng mã đơn hoặc
PNR, không phân biệt hoa thường), `status` (một trạng thái đơn hợp lệ),
`assignee` (`me` = việc của tôi, `unassigned` = chưa ai nhận),
`createdFrom`/`createdTo` (ngày `YYYY-MM-DD` hoặc thời điểm ISO).
Tham số lạ (email, SĐT, tên khách...) → `400`: tìm kiếm hỗ trợ không
bao giờ là tra cứu theo thông tin cá nhân.

## Che dữ liệu

Mọi phản hồi đều đã che: PNR dạng `X***9`, liên hệ `a***@example.com`,
hành khách chỉ còn loại khách + tên đã che (`N*** V***`), **không**
ngày sinh, không email/SĐT đầy đủ. Trường `actions` cố định là
`["claim","note","sync","release"]`.

## Quy tắc claim / ghi chú / sync / release

- Đơn chưa ai nhận: ai cũng claim được. Đã có người nhận: người đó
  claim lại thì giữ nguyên; nhân viên khác claim → `409 SUPPORT_CASE_CLAIMED`;
  trưởng ca (`support_lead`) claim → chuyển việc cho trưởng ca (reassign).
- Ghi chú, sync, release: chỉ người đang phụ trách hoặc trưởng ca,
  người khác → `403 SUPPORT_FORBIDDEN`.
- Sync chỉ xếp hàng đọc lại trạng thái từ hãng bằng phiên của chính
  đơn; đang có một sync chờ thì trả lại sync đó, không xếp trùng.
  Đơn `DRAFT` (chưa gửi giữ chỗ) → `422 NOT_BOOKED`.
- **Không có thao tác đặt lại vé (re-book) ở bàn hỗ trợ** — không có
  route `book`, `actions` không bao giờ chứa `book`. Đơn cần hỗ trợ
  đặc biệt (vd `SUPPORT_REVIEW`) xử lý ngoài hệ thống theo quy trình
  ngoại lệ, không đặt vé thay khách từ console.

## Nhật ký kiểm toán (audit)

Bảng `support_audit` ghi mọi thao tác: `SEARCH`, `VIEW`, `CLAIM`,
`REASSIGN`, `RELEASE`, `NOTE`, `SYNC`, lần bị từ chối do phạm vi
(`DENIED`, kèm thao tác đã thử) và xác thực thất bại (`AUTH_DENIED`,
actor `unknown`). Chi tiết audit chỉ chứa loại tiêu chí, bản băm sha256
của mã đã tìm, số kết quả, id/độ dài ghi chú — không bao giờ chứa mã
đơn/PNR gốc, liên hệ hay nội dung ghi chú.

## Giới hạn hiện tại

- Chưa có IdP/SSO thật: token tĩnh qua `SUPPORT_STAFF` trong kho bí
  mật; thu hồi token = sửa biến môi trường và khởi động lại API.
- Chưa có giao diện console FE (OTA sau); API này là nền cho nó.
- Ghi chú không sửa/xoá được qua API (append-only).
