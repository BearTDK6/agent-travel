#!/usr/bin/env bash
# reset-demo.sh — wipe the demo stack and rebuild it from scratch.
#
# Runs:  docker compose down -v --remove-orphans
#        docker compose up --build -d
#        scripts/smoke-demo.sh        (unless --no-smoke)
#
# WARNING: `down -v` DELETES the demo volumes (PostgreSQL, Redis, MongoDB).
# All demo data — seeded config, bookings, holds — is lost and re-seeded
# on the next start. That is the point of a reset, but it is irreversible.
#
# Usage:
#   scripts/reset-demo.sh [--yes] [--no-smoke] [--help]
# Without --yes it asks you to type "reset" (interactive terminals only);
# in a non-interactive shell without --yes it refuses and exits 2.
# WEB_PORT / API_PORT / DEMO_HOST env vars are passed to the smoke check.
#
# Exit codes: 0 = reset + smoke OK, 1 = a step failed, 2 = refused/bad usage.
set -u

ASSUME_YES=0
RUN_SMOKE=1

usage() {
  cat <<'EOF'
Usage: scripts/reset-demo.sh [--yes] [--no-smoke]
  --yes       skip the confirmation prompt (data loss is intended)
  --no-smoke  do not run scripts/smoke-demo.sh after starting
WARNING: deletes demo volumes (PostgreSQL/Redis/MongoDB). Irreversible.
Exit: 0 ok, 1 a step failed, 2 refused/bad usage.
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --yes|-y)   ASSUME_YES=1; shift ;;
    --no-smoke) RUN_SMOKE=0; shift ;;
    -h|--help)  usage; exit 0 ;;
    *) echo "ERROR: unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

# Always operate on the repo this script lives in, wherever it is called from.
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "$REPO_ROOT" || { echo "ERROR: cannot cd to ${REPO_ROOT}" >&2; exit 1; }

if [ ! -f docker-compose.yml ]; then
  echo "ERROR: docker-compose.yml not found in ${REPO_ROOT}" >&2
  exit 1
fi

# Docker Compose v2 ("docker compose") preferred; v1 binary as fallback.
if docker compose version >/dev/null 2>&1; then
  compose() { docker compose "$@"; }
elif command -v docker-compose >/dev/null 2>&1; then
  compose() { docker-compose "$@"; }
else
  echo "ERROR: Docker Compose not found. Install Docker (with the compose plugin) first:" >&2
  echo "  docker --version && docker compose version" >&2
  exit 1
fi

echo "Reset demo in ${REPO_ROOT}"
echo "WARNING: this DELETES all demo data (PostgreSQL/Redis/MongoDB volumes)"
echo "         and rebuilds the stack. This cannot be undone."

if [ "$ASSUME_YES" -ne 1 ]; then
  if [ -t 0 ]; then
    printf 'Type "reset" to continue: '
    read -r answer || answer=""
    if [ "$answer" != "reset" ]; then
      echo "Aborted — nothing was deleted."
      exit 2
    fi
  else
    echo "Refusing to delete demo data without confirmation." >&2
    echo "Re-run with --yes if the data loss is intended:" >&2
    echo "  scripts/reset-demo.sh --yes" >&2
    exit 2
  fi
fi

echo "==> docker compose down -v --remove-orphans"
if ! compose down -v --remove-orphans; then
  echo "FAIL: 'docker compose down -v' failed; stack left as-is." >&2
  exit 1
fi

echo "==> docker compose up --build -d"
if ! compose up --build -d; then
  echo "FAIL: 'docker compose up --build -d' failed. Inspect:" >&2
  echo "  docker compose ps && docker compose logs --tail=100" >&2
  exit 1
fi

echo "==> docker compose ps"
compose ps || true

if [ "$RUN_SMOKE" -eq 1 ]; then
  echo "==> scripts/smoke-demo.sh"
  if ! "${SCRIPT_DIR}/smoke-demo.sh"; then
    echo "FAIL: stack started but smoke check did not pass (see above)." >&2
    echo "Inspect: docker compose logs --tail=100 api web" >&2
    exit 1
  fi
fi

echo "PASS: demo reset complete — open http://${DEMO_HOST:-localhost}:${WEB_PORT:-3000}/"
exit 0
