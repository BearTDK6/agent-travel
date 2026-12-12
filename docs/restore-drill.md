# Diễn tập khôi phục — OTA-052 (#53)

Khôi phục bản sao lưu mã hóa (OTA-039, `scripts/backup-db.sh`) vào một
database **cô lập**, tắt mọi đường gửi ra ngoài trước khi bất kỳ
API/worker nào chạm vào DB đã khôi phục, rồi đối soát đơn ↔ outbox.
Mục tiêu: chứng minh khôi phục được và **không phát lại lệnh thật**
(Book, retrieve, thông báo, OTP) từ trạng thái chờ trong bản sao lưu.

## Chạy diễn tập

```bash
createdb ota_restore_drill   # tên DB bắt buộc chứa "drill" hoặc "restore"
DATABASE_URL=postgres://<user>:<pass>@<host>:5432/ota_restore_drill \
BACKUP_PASSPHRASE='<từ kho bí mật>' RESTORE_CONFIRM=yes \
  scripts/restore-drill.sh /var/backups/ota/ota-backup-<UTC>.dump.enc
```

`scripts/restore-drill.sh`:

1. Từ chối nếu tên DB đích không chứa `drill`/`restore` hoặc trông như
   production (`prod`/`live`) — diễn tập không bao giờ đè DB thật.
2. Khôi phục qua `scripts/restore-db.sh` (kiểm checksum `.sha256`,
   giải mã AES-256, `pg_restore --clean`), đo `restore_ms`.
3. **Cách ly gửi ra ngoài** trong một transaction, trước khi khởi động
   bất cứ tiến trình nào:
   - `hold_commands` PENDING/DISPATCHING/UNKNOWN → `QUARANTINED`
     (worker chỉ claim PENDING và đối soát DISPATCHING/UNKNOWN cũ —
     cả ba đều không còn kích hoạt được);
   - `retrieve_requests` PENDING → `QUARANTINED`;
   - `notification_outbox` PENDING → `SKIPPED`, xóa destination;
   - `order_lookup_otp_outbox` PENDING → `EXPIRED`, xóa destination/OTP;
   - xóa `order_lookup_grants`, hết hạn challenge đang mở;
   - xóa `worker_heartbeats` (không để tín hiệu "worker ok" cũ);
   - `payment_transactions` OPEN → `EXPIRED` (OTA-053): phiên thanh
     toán trong bản sao lưu không bao giờ dùng lại được sau khôi phục —
     khách mở giao dịch mới nếu đơn còn đủ điều kiện. Bản sao lưu cũ
     chưa có bảng này vẫn diễn tập bình thường (script kiểm tra bảng
     tồn tại trước, in `payment_transactions_table=absent`).
   - `payment_refunds` giữ nguyên (OTA-055): ghi nhận hoàn là lịch sử,
     không phải lệnh gửi ra ngoài — drill chỉ đếm
     (`payment_refunds_total`/tổng tiền) và kiểm tra bảng tồn tại
     trước cho bản sao lưu cũ (in `payment_refunds_table=absent`).
4. In đối soát **chỉ số đếm** (đơn theo trạng thái, lệnh giữ chỗ theo
   trạng thái, đơn thiếu lệnh, HELD thiếu lệnh DONE, các outbox,
   `order_events`, SystemConfig) và `outbound_pending_total`; khác 0
   là script thoát lỗi. Không in mã đơn/PNR/liên hệ/payload.

Sau diễn tập: không chạy worker/API với sender/provider thật trên DB
drill. Nếu cần kiểm tra thêm bằng worker, chỉ `PROVIDER_MODE=fake` +
`NOTIFY_MODE=fake`.

## Biên bản lần diễn tập đầu — 2026-12-12

Dữ liệu giả trên PostgreSQL 16 local (VM của đội agent), DB nguồn seed
4 đơn phủ mọi trạng thái chờ gửi ra ngoài: HELD+DONE kèm thông báo
PENDING, PENDING kèm lệnh Book PENDING, UNKNOWN kèm lệnh UNKNOWN cũ
10 phút, PENDING kèm lệnh DISPATCHING cũ 10 phút, retrieve PENDING,
OTP PENDING, grant tra cứu đang mở, heartbeat cũ. Backup mã hóa bằng
`scripts/backup-db.sh` (89.072 byte), khôi phục bằng
`scripts/restore-drill.sh` vào `ota052_restore_drill`:

| Số đo | Lần 1 | Lần 2 (khôi phục đè lại) |
| --- | ---: | ---: |
| `restore_ms` | 326 | 353 |
| `quarantine_ms` | 63 | 71 |
| `drill_total_ms` | 391 | 426 |

Cách ly: 3 lệnh giữ chỗ, 1 retrieve, 1 thông báo, 1 OTP, 1 grant,
1 challenge, 1 heartbeat. Đối soát sau khôi phục khớp DB nguồn:
4 đơn (HELD 1, PENDING 2, UNKNOWN 1), 4 lệnh giữ chỗ (DONE 1,
QUARANTINED 3), 0 đơn thiếu lệnh, 0 HELD thiếu lệnh DONE, 4
`order_events`, 0 đơn thiếu event, SystemConfig 1 dòng,
`outbound_pending_total=0`. Chốt chặn tên DB đã kiểm: trỏ vào
`ota_production` bị từ chối, exit 1, không khôi phục gì.

Chứng minh không phát lại: chạy worker thật (`apps/worker/dist`,
`PROVIDER_MODE=fake`, `NOTIFY_MODE=fake`) 6 giây trên DB đã khôi phục
— log chỉ có dòng khởi động/tắt, không dòng hold/notify/otp nào;
`attempts` của 4 lệnh giữ nguyên (1,0,1,1), trạng thái đơn/lệnh/
thông báo/OTP/retrieve không đổi, destination/OTP đã xóa,
`order_events` vẫn 4.

## Giới hạn / chưa kiểm chứng

- Số đo trên là DB giả rất nhỏ trên máy local — **không** phải RTO
  production. Cần diễn tập lại với bản sao lưu thật (kích thước thật,
  trên company server) trước khi công bố thời gian khôi phục cam kết.
- Script này chỉ cho diễn tập. Khôi phục thật sau sự cố là quyết định
  vận hành riêng: mỗi lệnh `QUARANTINED` phải đối soát theo
  `client_ref` với nhà cung cấp (OTA-032) trước khi quyết định gửi
  tiếp hay hủy — không bao giờ gửi lại Book mù, không tự bật lại
  thông báo/OTP cũ. Giao dịch thanh toán `OPEN` bị hết hạn khi khôi
  phục cũng vậy: tiền đã về cho một giao dịch bị hết hạn kiểu này phải
  đối soát thủ công qua truy vấn OTA-055 (`LATE_PAID` + ca hỗ trợ),
  không tự áp vào đơn.
- Chưa có lịch diễn tập định kỳ tự động; gợi ý chạy mỗi quý và trước
  mỗi lần nâng cấp lớn, ghi biên bản số đo vào issue vận hành.
