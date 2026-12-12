# Bàn hỗ trợ nội bộ (OTA-042, #43; giao diện OTA-047, #48)

Backend cho nhân viên hỗ trợ tra cứu và xử lý đơn: tìm đơn, nhận việc
(claim), ghi chú, đồng bộ lại trạng thái từ hãng (sync), trả việc
(release), kèm giao diện console FE tối thiểu (OTA-047). Tài liệu này
là hợp đồng API + mô tả giao diện.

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
`["claim","note","sync","release"]`. Phản hồi còn kèm `holdUntil`,
`payBy` (hạn thanh toán; `null` khi đơn đang bị chặn thanh toán, cùng
quy tắc với view của khách) và `lastRetrievedAt` (lần kiểm tra cuối
với hãng; `null` = chưa từng đồng bộ) để console sắp xếp theo hạn
chót và hiển thị lần kiểm tra cuối.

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

## Giao diện console FE (OTA-047, #48)

- Route hash `#/ho-tro` (nút "Hỗ trợ nội bộ" trên header). Hash không
  chứa token: nhân viên nhập mã xác thực vào form, mã **chỉ giữ trong
  bộ nhớ** của trang (không localStorage/sessionStorage/cookie/URL);
  tải lại trang hoặc bấm "Đăng xuất (xoá mã xác thực)" là mất mã.
  Mọi lời gọi gửi `Authorization: Bearer <mã>` tới `/api/v1/support/*`,
  không dùng cookie khách/CSRF.
- Đăng nhập tải ngay hàng chờ mặc định `assignee=unassigned` (API cần
  ≥1 tiêu chí). Bộ lọc: mã đơn/PNR khớp đúng, trạng thái, người phụ
  trách (`unassigned`/`me`/tất cả), khoảng ngày tạo — đúng 5 tiêu chí
  API cho phép. Danh sách sắp xếp phía FE theo hạn chót gần nhất trước
  (sớm hơn trong `payBy`/`holdUntil`; ca không hạn xuống cuối), kèm
  nhãn quá hạn/sắp tới hạn (≤2 giờ) và **lần kiểm tra cuối**
  (`lastRetrievedAt`, hoặc "chưa kiểm tra với hãng").
- Chi tiết ca: thông tin đã che, chặng bay, dòng thời gian dựng chỉ từ
  mốc thời gian API trả (tạo đơn, chuyển hỗ trợ, kiểm tra cuối, hạn
  giữ/thanh toán, ghi chú — không bịa sự kiện), ghi chú (xem + thêm
  1..2000 ký tự), và các thao tác theo `actions` API trả:
  nhận việc / lưu ghi chú / đồng bộ với hãng / trả việc. Sau mỗi thao
  tác FE đọc lại chi tiết + danh sách để hiển thị đúng trạng thái máy
  chủ (đồng bộ chỉ xếp hàng; bấm "Tải lại chi tiết" để xem lần kiểm
  tra cuối mới).
- **Không có lệnh thu tiền, xuất vé hay đặt lại vé** trên console: FE
  chỉ render 4 action `claim/note/sync/release` (action lạ trong
  payload bị loại bỏ), và client API không có lời gọi thanh toán/đặt
  vé nào. Lỗi 401 (mã sai/thu hồi → xoá mã, về form đăng nhập), 403
  (ca của người khác), 409 (vừa bị nhận), 503 (chưa cấu hình
  `SUPPORT_STAFF`), 422/404/400 hiển thị thông báo tiếng Việt rõ,
  không bao giờ lộ mã xác thực.

## Giới hạn hiện tại

- Chưa có IdP/SSO thật: token tĩnh qua `SUPPORT_STAFF` trong kho bí
  mật; thu hồi token = sửa biến môi trường và khởi động lại API.
- Ghi chú không sửa/xoá được qua API (append-only).
- Danh sách tối đa 50 ca/lần lọc (giới hạn API), chưa có phân trang;
  đồng bộ là xếp hàng bất đồng bộ nên lần kiểm tra cuối cập nhật khi
  worker chạy xong và nhân viên tải lại chi tiết.
