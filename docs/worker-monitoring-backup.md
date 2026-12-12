# Theo dõi worker, tuổi outbox, lock bị bỏ & sao lưu — OTA-039 (#40)

## Tín hiệu trong `GET /api/v1/observability`

Ngoài thống kê tìm kiếm của OTA-027, response có khối `worker`:

```json
{
  "worker": {
    "status": "ok",
    "lastHeartbeatAt": "2026-12-12T02:45:00.000Z",
    "heartbeatAgeMs": 800,
    "workerCount": 1,
    "outbox": {
      "pending": 0, "dispatching": 0, "unknown": 0, "retrievePending": 0,
      "oldestPendingAt": null, "oldestDispatchingAt": null,
      "oldestRetrievePendingAt": null,
      "oldestPendingAgeMs": null, "oldestDispatchingAgeMs": null,
      "oldestRetrievePendingAgeMs": null
    },
    "thresholds": { "heartbeatStaleMs": 15000, "outboxAgeAlertMs": 30000, "abandonedLockMs": 30000 },
    "alerts": []
  }
}
```

- Worker ghi heartbeat vào bảng `worker_heartbeats` mỗi vòng poll (tối đa
  1 lần/giây, id từ `WORKER_ID` hoặc `hostname-pid`). Ghi heartbeat lỗi
  không dừng xử lý giữ chỗ — heartbeat cũ chính là tín hiệu cảnh báo.
- Tuổi outbox đo từ `hold_commands.created_at` (PENDING) và
  `retrieve_requests.created_at` (PENDING); tuổi lock đo từ
  `hold_commands.updated_at` của lệnh DISPATCHING (mốc worker nhận lệnh).
- Cảnh báo (không chốt cứng — tự biến mất khi worker chạy lại và xử lý
  xong hàng đợi):
  - `WORKER_DOWN`: chưa từng có heartbeat hoặc heartbeat cũ hơn
    `WORKER_HEARTBEAT_STALE_MS` (mặc định 15s).
  - `OUTBOX_AGE_EXCEEDED`: lệnh chờ cũ nhất quá `OUTBOX_AGE_ALERT_MS`
    (mặc định 30s).
  - `ABANDONED_LOCK`: DISPATCHING quá `ABANDONED_LOCK_MS` (mặc định 30s,
    khớp ngưỡng stale của worker). Worker tự đối soát các lệnh này theo
    `client_ref` (OTA-032), **không gửi lại Book**; ops chỉ cần kiểm tra
    worker còn sống, không sửa tay trạng thái lệnh.
- Khối `worker` chỉ chứa số đếm và tuổi — không id đơn, không dữ liệu
  khách. Endpoint vẫn nên chỉ mở trong mạng nội bộ như OTA-027.

Kiểm tra nhanh khi nghi worker dừng:

```bash
curl -s http://localhost:3001/api/v1/observability | python3 -m json.tool
docker compose ps worker && docker compose logs --tail=50 worker
```

## Sao lưu mã hóa

```bash
DATABASE_URL=postgres://ota:...@localhost:5432/ota_dev \
BACKUP_PASSPHRASE='<từ kho bí mật, ≥12 ký tự>' \
BACKUP_DIR=/var/backups/ota BACKUP_KEEP=14 \
scripts/backup-db.sh
```

- `pg_dump` custom format → `openssl enc -aes-256-cbc -salt -pbkdf2
  -iter 200000` → file `ota-backup-<UTC>.dump.enc` + checksum
  `.sha256` đi kèm; giữ `BACKUP_KEEP` bản mới nhất.
- Thiếu `BACKUP_PASSPHRASE` là script từ chối chạy — không bao giờ ghi
  bản sao lưu không mã hóa. Passphrase không nằm trong repo/`.env` mẫu;
  mất passphrase là mất bản sao lưu, hãy lưu ở kho bí mật riêng.
- Dữ liệu hành khách trong DB đã mã hóa at-rest (OTA-028) nhưng bản sao
  lưu vẫn chứa dữ liệu vận hành nhạy cảm: lưu ngoài máy chủ, quyền đọc
  tối thiểu.
- Lịch gợi ý: cron hằng ngày + một bản trước mỗi lần nâng cấp/migration.

## Khôi phục (diễn tập trước khi cần thật)

```bash
# 1) Diễn tập vào DB nháp trước:
createdb ota_restore_drill
DATABASE_URL=postgres://ota:...@localhost:5432/ota_restore_drill \
BACKUP_PASSPHRASE='<...>' RESTORE_CONFIRM=yes \
scripts/restore-db.sh /var/backups/ota/ota-backup-<UTC>.dump.enc
# 2) Kiểm tra: số đơn, SystemConfig, migration chạy lại idempotent.
# 3) Chỉ khôi phục đè DB thật khi đã chắc chắn; script yêu cầu
#    RESTORE_CONFIRM=yes và kiểm checksum trước khi giải mã.
```

`pg_restore --clean --if-exists` xóa object cũ trong DB đích trước khi
nạp — không trỏ nhầm `DATABASE_URL` sang production khi diễn tập.
