#!/usr/bin/env bash
# OTA-039 (#40): encrypted PostgreSQL backup.
#
#   DATABASE_URL=postgres://... BACKUP_PASSPHRASE='...' scripts/backup-db.sh
#
# pg_dump (custom format) -> openssl AES-256-CBC + PBKDF2 -> SHA-256
# checksum sidecar. The passphrase comes from the environment only
# (secret manager / shell), never from a file in this repo, and the
# script refuses to run without it: an unencrypted backup of orders +
# passenger data must never be written by accident. PII inside the dump
# is additionally encrypted at rest by the app (OTA-028), but the dump
# still contains order/contact ciphertext + operational data, so treat
# the .enc file as sensitive and store it off-host.
#
# Env: BACKUP_DIR (default ./backups), BACKUP_KEEP (default 14 files).
set -euo pipefail

: "${DATABASE_URL:?DATABASE_URL is required}"
: "${BACKUP_PASSPHRASE:?BACKUP_PASSPHRASE is required (refusing unencrypted backup)}"
if [ "${#BACKUP_PASSPHRASE}" -lt 12 ]; then
  echo "BACKUP_PASSPHRASE must be at least 12 characters" >&2
  exit 1
fi
BACKUP_DIR="${BACKUP_DIR:-./backups}"
BACKUP_KEEP="${BACKUP_KEEP:-14}"
mkdir -p "$BACKUP_DIR"

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
out="$BACKUP_DIR/ota-backup-$stamp.dump.enc"
tmp="$(mktemp)"
trap 'rm -f "$tmp"' EXIT

pg_dump "$DATABASE_URL" --format=custom --no-owner > "$tmp"
openssl enc -aes-256-cbc -salt -pbkdf2 -iter 200000 \
  -pass env:BACKUP_PASSPHRASE -in "$tmp" -out "$out"
( cd "$BACKUP_DIR" && sha256sum "$(basename "$out")" > "$(basename "$out").sha256" )
echo "backup written: $out ($(stat -c%s "$out") bytes, sha256 sidecar alongside)"

# Retention: keep the newest BACKUP_KEEP encrypted backups.
ls -1t "$BACKUP_DIR"/ota-backup-*.dump.enc 2>/dev/null | tail -n +"$((BACKUP_KEEP + 1))" | while read -r old; do
  rm -f "$old" "$old.sha256"
  echo "pruned old backup: $old"
done
