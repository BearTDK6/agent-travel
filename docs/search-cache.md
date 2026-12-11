# Quản lý phiên tìm và cache — OTA-018 (#19)

Kết quả tìm kiếm là **cache ngắn hạn gắn với một phiên khách**, không phải dữ liệu
lâu dài. Tài liệu này ghi lại hợp đồng mà BE thực thi (S1, theo Plan §05,
§08–§11 và OTA-DEV-AGENT-PROMPT.md §29/§35/§37).

## Ràng buộc của một bản ghi tìm kiếm (`flight_searches`)

| Trường | Ý nghĩa | Nguồn |
| --- | --- | --- |
| `session_id` | Phiên khách (`ota_session`) sở hữu kết quả | Cookie phiên, CSRF token HMAC gắn với session |
| `provider_ref` | Mã khách hàng / mã phiên tìm phía nhà cung cấp | Fake mode: `fake-<uuid>`; Airdata thật: token search của provider (OTA-002/OTA-016). Không bao giờ là PNR thật |
| `expires_at` | Hạn dùng của cache: lúc tạo + **30 phút** (`SEARCH_TTL_MS`) | BE tính, trả về cho FE trong cả `POST /flight-searches` (202) và `GET /flight-searches/:id` (`expiresAt`) |
| `fee_version` | Phiên bản bảng phí lúc tìm (`SystemConfig.version`) | Đọc từ `GET /api/v1/system-config` tại thời điểm tìm; giá trong cache được tính theo phiên bản này |

## Hành vi khi hết hạn / sai phiên

- **Sai phiên:** `GET /flight-searches/:id`, tạo quote, đọc đơn → **404
  `NOT_FOUND`** (không lộ kết quả thuộc phiên khác). Token CSRF của phiên khác
  → **403 `CSRF_FAILED`**.
- **Hết hạn (quá `expiresAt`):** `GET /flight-searches/:id` và
  `POST /flight-quotes` từ search đó → **410 `SEARCH_EXPIRED`**, message
  "Kết quả tìm kiếm đã hết hạn, vui lòng tìm lại chuyến bay để xem giá mới
  nhất.", `action: "RESEARCH"`, `retryable: false`. FE tìm lại thay vì dùng
  giá cũ.
- **Bản ghi cũ (trước OTA-018, không có `expires_at`):** Postgres trả về
  `expiresAt` = epoch → coi như đã hết hạn, không dùng giá cũ vô thời hạn.
  Migration idempotent (`ADD COLUMN IF NOT EXISTS`).

## Những gì KHÔNG thuộc OTA-018

- Revalidate phiên bản phí lúc tạo quote (giá/bảng phí đổi sau khi tìm) —
  thuộc **OTA-019** (phụ thuộc OTA-017 + OTA-018).
- Redis giữ phiên tìm / MongoDB lưu mẫu lỗi (prompt §29) — tech debt OTA-005,
  demo S0/S1 dùng PostgreSQL + in-memory store với cùng ngữ nghĩa.
- FE hiển thị đồng hồ đếm ngược `expiresAt` — việc FE, theo sau (OTA-022/023).

## Kiểm thử (TC-09)

`apps/api/test/app.test.ts` — "OTA-018 (TC-09)": TTL ≈ 30 phút; `providerRef`
dạng `fake-<uuid>`, `feeVersion = 1` (mặc định `SystemConfig`); hết hạn →
GET 410 + quote 410 với `action: "RESEARCH"`; phiên khác vẫn 404.
