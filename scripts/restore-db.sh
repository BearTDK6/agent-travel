#!/usr/bin/env bash
# OTA-039 (#40): restore an encrypted backup made by scripts/backup-db.sh.
#
#   DATABASE_URL=postgres://... BACKUP_PASSPHRASE='...' RESTORE_CONFIRM=yes \
#     scripts/restore-db.sh backups/ota-backup-YYYYMMDDTHHMMSSZ.dump.enc
#
# Destructive: pg_restore --clean drops existing objects in the target
# database first. RESTORE_CONFIRM=yes is required so a restore can
# never happen from a stray command; point DATABASE_URL at a scratch
# database first when rehearsing (see docs/worker-monitoring-backup.md).
set -euo pipefail

: "${DATABASE_URL:?DATABASE_URL is required}"
: "${BACKUP_PASSPHRASE:?BACKUP_PASSPHRASE is required}"
if [ "${RESTORE_CONFIRM:-}" != "yes" ]; then
  echo "Refusing: set RESTORE_CONFIRM=yes to confirm overwriting the target database" >&2
  exit 1
fi
file="${1:?usage: restore-db.sh <backup.dump.enc>}"
[ -f "$file" ] || { echo "backup file not found: $file" >&2; exit 1; }

if [ -f "$file.sha256" ]; then
  ( cd "$(dirname "$file")" && sha256sum -c "$(basename "$file").sha256" )
else
  echo "warning: no .sha256 sidecar, skipping checksum verification" >&2
fi

tmp="$(mktemp)"
trap 'rm -f "$tmp"' EXIT
openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 \
  -pass env:BACKUP_PASSPHRASE -in "$file" -out "$tmp"
pg_restore --clean --if-exists --no-owner -d "$DATABASE_URL" "$tmp"
echo "restore complete into target database"
