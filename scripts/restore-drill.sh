#!/usr/bin/env bash
# OTA-052 (#53): restore drill into an ISOLATED database.
#
#   DATABASE_URL=postgres://.../ota_restore_drill \
#   BACKUP_PASSPHRASE='<from secret manager>' RESTORE_CONFIRM=yes \
#     scripts/restore-drill.sh backups/ota-backup-YYYYMMDDTHHMMSSZ.dump.enc
#
# Restores an OTA-039 encrypted backup, then — before any API/worker is
# started against the restored database — quarantines every outbound
# queue so a drill can never replay a real command:
#   hold_commands          PENDING/DISPATCHING/UNKNOWN -> QUARANTINED
#                          (worker only claims PENDING and reconciles
#                          stale DISPATCHING/UNKNOWN, so none can fire)
#   retrieve_requests      PENDING -> QUARANTINED
#   notification_outbox    PENDING/SENDING -> SKIPPED, destination cleared
#   order_lookup_otp_outbox PENDING/SENDING -> EXPIRED, destination/OTP cleared
#                          (SENDING = #125 claim committed, send unproven)
#   order_lookup_grants    deleted; open challenges expired
#   worker_heartbeats      deleted (no stale "worker ok" signal)
#   payment_transactions   OPEN -> EXPIRED (OTA-053; a payment session
#                          from the backup must never be reused — the
#                          customer opens a fresh one if still eligible.
#                          Skipped when the backup predates the table)
#   ticketing_attempts     ISSUING -> UNKNOWN (OTA-056; a restored
#                          in-flight issuance is unproven — it must
#                          block re-initiation until reconcile, never
#                          blindly re-issue. TICKETED/UNKNOWN/FAILED
#                          attempts and ticket_documents are history,
#                          kept and only counted)
#   payment_refunds        kept untouched (OTA-055; refund recordings
#                          are history, never an outbound command — a
#                          drill must not erase or replay them. Only
#                          counted, guarded for pre-OTA-055 backups)
# Then prints a counts-only reconciliation (orders vs outboxes) and the
# measured restore/quarantine durations. No order codes, PNRs, contacts
# or payloads are printed.
#
# Safety rails: the target database name must contain "drill" or
# "restore" and must not look like production; RESTORE_CONFIRM=yes is
# required (enforced by restore-db.sh). This script is for drills only —
# a real disaster restore needs an explicit ops decision on each
# quarantined command (reconcile by client_ref, never blind re-Book),
# see docs/restore-drill.md.
set -euo pipefail

: "${DATABASE_URL:?DATABASE_URL is required (isolated drill database)}"
: "${BACKUP_PASSPHRASE:?BACKUP_PASSPHRASE is required}"
file="${1:?usage: restore-drill.sh <backup.dump.enc>}"
[ -f "$file" ] || { echo "backup file not found: $file" >&2; exit 1; }

# Database name = last path segment of the URL, query stripped.
db_name="${DATABASE_URL%%\?*}"
db_name="${db_name##*/}"
case "$db_name" in
  *drill*|*restore*) ;;
  *)
    echo "Refusing: target database '$db_name' does not contain 'drill' or 'restore'." >&2
    echo "Restore drills must land in an isolated database, never production." >&2
    exit 1
    ;;
esac
case "$db_name" in
  *prod*|*live*)
    echo "Refusing: target database '$db_name' looks like production." >&2
    exit 1
    ;;
esac

script_dir="$(cd "$(dirname "$0")" && pwd)"
now_ms() { date +%s%3N; }

echo "restore drill target database: $db_name"
restore_start="$(now_ms)"
DATABASE_URL="$DATABASE_URL" BACKUP_PASSPHRASE="$BACKUP_PASSPHRASE" \
  RESTORE_CONFIRM="${RESTORE_CONFIRM:-}" "$script_dir/restore-db.sh" "$file"
restore_end="$(now_ms)"
echo "restore_ms=$((restore_end - restore_start))"

quarantine_start="$(now_ms)"
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -At -F'=' <<'SQL'
BEGIN;
WITH q AS (
  UPDATE hold_commands SET status = 'QUARANTINED', updated_at = now()
   WHERE status IN ('PENDING', 'DISPATCHING', 'UNKNOWN') RETURNING 1)
SELECT 'quarantined_hold_commands', count(*) FROM q;
WITH q AS (
  UPDATE retrieve_requests SET status = 'QUARANTINED', updated_at = now()
   WHERE status = 'PENDING' RETURNING 1)
SELECT 'quarantined_retrieve_requests', count(*) FROM q;
WITH q AS (
  UPDATE notification_outbox
     SET status = 'SKIPPED', destination_encrypted = '',
         last_error = 'restore-drill quarantine (OTA-052)', updated_at = now()
   WHERE status IN ('PENDING', 'SENDING') RETURNING 1)
SELECT 'quarantined_notifications', count(*) FROM q;
WITH q AS (
  UPDATE order_lookup_otp_outbox
     SET status = 'EXPIRED', destination_encrypted = '', otp_encrypted = ''
   WHERE status IN ('PENDING', 'SENDING') RETURNING 1)
SELECT 'quarantined_otp', count(*) FROM q;
WITH q AS (DELETE FROM order_lookup_grants RETURNING 1)
SELECT 'revoked_lookup_grants', count(*) FROM q;
WITH q AS (
  UPDATE order_lookup_challenges SET expires_at = now()
   WHERE consumed_at IS NULL AND expires_at > now() RETURNING 1)
SELECT 'expired_lookup_challenges', count(*) FROM q;
WITH q AS (DELETE FROM worker_heartbeats RETURNING 1)
SELECT 'cleared_worker_heartbeats', count(*) FROM q;
COMMIT;
SQL
# OTA-053: expire OPEN payment transactions. A backup taken before
# OTA-053 has no payment_transactions table — the drill must still run
# on it, so check existence first instead of referencing the table
# unconditionally (which would abort the whole quarantine).
has_payment_transactions="$(psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -Atc \
  "SELECT to_regclass('public.payment_transactions') IS NOT NULL")"
if [ "$has_payment_transactions" = "t" ]; then
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -At -F'=' <<'SQL'
WITH q AS (
  UPDATE payment_transactions SET status = 'EXPIRED', updated_at = now()
   WHERE status = 'OPEN' RETURNING 1)
SELECT 'quarantined_payment_transactions', count(*) FROM q;
SQL
else
  echo "payment_transactions_table=absent (pre-OTA-053 backup, nothing to quarantine)"
  echo "quarantined_payment_transactions=0"
fi
# OTA-056: an ISSUING ticketing attempt in the backup may or may not
# have issued provider-side; mark it UNKNOWN so it blocks any fresh
# initiation until staff reconcile by attempt reference. Guarded for
# pre-OTA-056 backups without the table.
has_ticketing_attempts="$(psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -Atc \
  "SELECT to_regclass('public.ticketing_attempts') IS NOT NULL")"
if [ "$has_ticketing_attempts" = "t" ]; then
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -At <<'SQL'
WITH q AS (
  UPDATE ticketing_attempts
     SET status = 'UNKNOWN', failure_reason = 'RESTORE_DRILL',
         updated_at = now()
   WHERE status = 'ISSUING' RETURNING 1)
SELECT 'quarantined_ticketing_attempts', count(*) FROM q;
SQL
else
  echo "ticketing_attempts_table=absent (pre-OTA-056 backup, nothing to quarantine)"
  echo "quarantined_ticketing_attempts=0"
fi
quarantine_end="$(now_ms)"
echo "quarantine_ms=$((quarantine_end - quarantine_start))"

echo "--- reconciliation (counts only) ---"
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -At -F'=' <<'SQL'
SELECT 'orders_total', count(*) FROM orders;
SELECT 'orders_by_status.' || status, count(*) FROM orders GROUP BY status ORDER BY status;
SELECT 'hold_commands_total', count(*) FROM hold_commands;
SELECT 'hold_commands_by_status.' || status, count(*) FROM hold_commands GROUP BY status ORDER BY status;
SELECT 'orders_without_hold_command', count(*) FROM orders o
 WHERE NOT EXISTS (SELECT 1 FROM hold_commands h WHERE h.order_id = o.id);
SELECT 'held_orders_without_done_command', count(*) FROM orders o
 WHERE o.status = 'HELD' AND NOT EXISTS (
   SELECT 1 FROM hold_commands h WHERE h.order_id = o.id AND h.status = 'DONE');
SELECT 'retrieve_requests_by_status.' || status, count(*) FROM retrieve_requests GROUP BY status ORDER BY status;
SELECT 'notification_outbox_by_status.' || status, count(*) FROM notification_outbox GROUP BY status ORDER BY status;
SELECT 'otp_outbox_by_status.' || status, count(*) FROM order_lookup_otp_outbox GROUP BY status ORDER BY status;
SELECT 'order_events_total', count(*) FROM order_events;
SELECT 'orders_without_events', count(*) FROM orders o
 WHERE NOT EXISTS (SELECT 1 FROM order_events e WHERE e.order_id = o.id);
SELECT 'system_config_rows', count(*) FROM "SystemConfig";
SELECT 'outbound_pending_total',
  (SELECT count(*) FROM hold_commands WHERE status IN ('PENDING', 'DISPATCHING', 'UNKNOWN'))
+ (SELECT count(*) FROM retrieve_requests WHERE status = 'PENDING')
+ (SELECT count(*) FROM notification_outbox WHERE status = 'PENDING')
+ (SELECT count(*) FROM order_lookup_otp_outbox WHERE status = 'PENDING');
SQL
if [ "$has_payment_transactions" = "t" ]; then
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -At -F'=' <<'SQL'
SELECT 'payment_transactions_by_status.' || status, count(*)
  FROM payment_transactions GROUP BY status ORDER BY status;
SELECT 'payment_transactions_open', count(*)
  FROM payment_transactions WHERE status = 'OPEN';
SQL
fi
# OTA-055: refund recordings are history — count only, never mutate.
# A backup taken before OTA-055 has no payment_refunds table.
has_payment_refunds="$(psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -Atc \
  "SELECT to_regclass('public.payment_refunds') IS NOT NULL")"
if [ "$has_payment_refunds" = "t" ]; then
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -At -F'=' <<'SQL'
SELECT 'payment_refunds_total', count(*) FROM payment_refunds;
SELECT 'payment_refunds_amount_vnd', COALESCE(SUM(amount_vnd), 0)
  FROM payment_refunds;
SQL
else
  echo "payment_refunds_table=absent (pre-OTA-055 backup, no refund history)"
  echo "payment_refunds_total=0"
fi
# OTA-056: ticketing attempts/documents are history — count only.
if [ "$has_ticketing_attempts" = "t" ]; then
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -At <<'SQL'
SELECT 'ticketing_attempts_by_status.' || status, count(*)
  FROM ticketing_attempts GROUP BY status ORDER BY status;
SELECT 'ticket_documents_total', count(*) FROM ticket_documents;
SQL
else
  echo "ticketing_attempts_total=0"
  echo "ticket_documents_total=0"
fi

pending="$(psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -Atc "
  SELECT (SELECT count(*) FROM hold_commands WHERE status IN ('PENDING','DISPATCHING','UNKNOWN'))
       + (SELECT count(*) FROM retrieve_requests WHERE status = 'PENDING')
       + (SELECT count(*) FROM notification_outbox WHERE status IN ('PENDING','SENDING'))
       + (SELECT count(*) FROM order_lookup_otp_outbox WHERE status IN ('PENDING','SENDING'))")"
if [ "$has_payment_transactions" = "t" ]; then
  open_payments="$(psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -Atc \
    "SELECT count(*) FROM payment_transactions WHERE status = 'OPEN'")"
  pending=$((pending + open_payments))
fi
if [ "$pending" != "0" ]; then
  echo "FAIL: $pending outbound rows still pending after quarantine" >&2
  exit 1
fi
echo "drill_total_ms=$((quarantine_end - restore_start))"
echo "restore drill OK: outbound queues quarantined, do not start worker/API with real senders against this database"
