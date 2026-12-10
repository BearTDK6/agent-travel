# AGENTS.md — quy ước đội agent (OTA vé máy bay)

PM: Muse. PO: Nguyen. Backlog: GitHub Issues mã OTA-001 → OTA-075
(epic OTA-000), sprint S0–S5. Mốc đầu: demo S0 một chiều HAN→SGN bằng
FakeFlightProvider (OTA-003 → OTA-012 + OTA-014).

## Quy trình mỗi issue

1. **Issue-first:** mọi thay đổi đều gắn với một issue OTA; agent phụ trách
   comment kế hoạch ngắn + phạm vi file/module trước khi code, không sửa
   ngoài phạm vi issue.
2. Triển khai kèm test phù hợp; chạy `pnpm lint`, `pnpm typecheck`,
   `pnpm test`, `pnpm build` và comment **kết quả thật** vào issue.
3. Commit tham chiếu mã OTA + số issue (vd `OTA-014: scaffold workspace (#15)`),
   merge/push thẳng `main` sau khi test pass.
4. **QA độc lập** kiểm chứng theo điều kiện nghiệm thu, comment bằng chứng
   đã lọc dữ liệu nhạy cảm. PM mới đóng issue khi nghiệm thu đạt; bị chặn
   thì gắn nhãn `blocked` và ghi rõ cần ai quyết định gì.

## Quy tắc cứng

- Không commit secret, dữ liệu khách thật, PNR/OTP thật. `.env` không vào git;
  `.env.example` chỉ giá trị giả local.
- Không đặt vé thật/thu tiền/xuất vé ở giai đoạn fake; tích hợp BGT thật chỉ
  sau khi có hợp đồng + sandbox được duyệt (OTA-002).
- Giá tổng do BE tính (VND số nguyên); FE không tự quyết giá/hạn giữ.
- Chống trùng Book: Idempotency-Key + ràng buộc DB + trạng thái `UNKNOWN`
  khi mất phản hồi — không đoán PNR, không gửi lại Book khi chưa có bằng chứng.
- Cấu hình thương hiệu/vận hành đọc từ `SystemConfig` (DB) qua
  `GET /api/v1/system-config`; mặc định seed Muse, FE có fallback mặc định.
- Log phải che liên hệ/PNR; không log OTP, giấy tờ, dữ liệu thanh toán.
