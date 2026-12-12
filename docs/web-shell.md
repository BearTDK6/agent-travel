# Khung web & quy ước client (OTA-008)

## Route (hash, không token trong URL)

| Hash | Màn hình |
|---|---|
| ``, `#`, `#/` | Tìm chuyến (điểm Back quay về) |
| `#/don-hang/<id>` (query chỉ là gợi ý đối soát, OTA-058) | Đơn hàng |
| `#/tra-cuu` | Tra cứu đơn (mã/grant chỉ ở bộ nhớ, OTA-046) |
| `#/ho-tro` | Hỗ trợ nội bộ (token nhân viên chỉ ở bộ nhớ, OTA-047) |
| `#noi-dung` | Anchor skip-link, không phải route |
| Khác | "Không tìm thấy trang" + nút về tìm chuyến |

Parser thuần duy nhất: `parseHashRoute` trong `apps/web/src/logic.ts`.
Hash lạ không bao giờ giữ nguyên màn hình cũ; query trên
`#/tra-cuu`/`#/ho-tro` bị coi là route lạ vì chỉ có thể mang token.

## Boundary & thử lại an toàn

- `AppErrorBoundary` bọc toàn app (`main.tsx`): lỗi render hiện thẻ
  khôi phục chung, không chi tiết lỗi (có thể chứa dữ liệu khách/đơn),
  chỉ nút tải lại để đọc lại trạng thái từ máy chủ — không tự thử lại
  giữ chỗ/thanh toán. Chunk hỗ trợ vẫn có boundary riêng (QA #130).
- Thử lại chỉ gắn cho thao tác đọc an toàn: kết nối session/cấu hình,
  tìm chuyến. Thao tác ghi dựa vào idempotency key hiện có, không có
  nút "thử lại mù".

## Quy ước lỗi API (`apps/web/src/api.ts`)

- Mọi lỗi là `ApiError{status, message, code?}`; `message`/`code`
  không phải chuỗi từ máy chủ bị thay bằng thông báo chung theo status.
- Phản hồi 2xx rỗng/không phải JSON là `BAD_RESPONSE` (502), không
  trả `null` cho caller dereference.
- Mỗi request timeout 30 giây (`API_TIMEOUT_MS`), tính cả lúc đọc
  body (QA #144 — headers về mà body treo vẫn là `TIMEOUT`, không
  treo vô hạn, không lộ `AbortError` thô); đọc cấu hình
  `GET /api/v1/system-config` cũng cùng giới hạn này. Abort phía
  client không hủy được phía máy chủ nên lỗi `TIMEOUT` nói rõ kết
  quả chưa rõ, phải kiểm tra trạng thái đơn trước khi thử lại thao
  tác ghi.
- CSRF: refresh + thử lại đúng một lần chỉ khi 403 `CSRF_FAILED`
  (OTA-007), không thử lại lỗi nghiệp vụ.

Build/typecheck riêng: `pnpm --filter @ota/web run build|typecheck`
(VM cron không có pnpm: dùng `node_modules/.bin` tương đương).
