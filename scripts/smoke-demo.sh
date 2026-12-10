#!/usr/bin/env bash
# smoke-demo.sh — wait until the demo stack answers, then report clearly.
#
# Checks (HTTP 2xx/3xx required):
#   web : http://<host>:<web-port>/          (default localhost:3000)
#   api : http://<host>:<api-port>/health    (default localhost:3001)
#
# Usage:
#   scripts/smoke-demo.sh [--host HOST] [--web-port N] [--api-port N]
#                         [--timeout SECONDS] [--interval SECONDS]
# Environment overrides: DEMO_HOST, WEB_PORT, API_PORT,
#                        SMOKE_TIMEOUT, SMOKE_INTERVAL
# (flags win over environment). WEB_PORT/API_PORT match .env.example.
#
# Exit codes: 0 = both endpoints OK, 1 = timed out / not OK, 2 = bad usage.
set -u

HOST="${DEMO_HOST:-localhost}"
WEB_PORT="${WEB_PORT:-3000}"
API_PORT="${API_PORT:-3001}"
TIMEOUT="${SMOKE_TIMEOUT:-120}"
INTERVAL="${SMOKE_INTERVAL:-2}"

usage() {
  cat <<'EOF'
Usage: scripts/smoke-demo.sh [--host HOST] [--web-port N] [--api-port N]
                             [--timeout SECONDS] [--interval SECONDS]
Waits for web http://HOST:WEB_PORT/ and api http://HOST:API_PORT/health.
Defaults: host=localhost web-port=3000 api-port=3001 timeout=120 interval=2.
Env overrides: DEMO_HOST WEB_PORT API_PORT SMOKE_TIMEOUT SMOKE_INTERVAL.
Exit: 0 both OK, 1 timeout/not OK, 2 bad usage.
EOF
}

die_usage() { echo "ERROR: $*" >&2; usage >&2; exit 2; }

while [ $# -gt 0 ]; do
  case "$1" in
    --host)     [ $# -ge 2 ] || die_usage "--host needs a value"; HOST="$2"; shift 2 ;;
    --web-port) [ $# -ge 2 ] || die_usage "--web-port needs a value"; WEB_PORT="$2"; shift 2 ;;
    --api-port) [ $# -ge 2 ] || die_usage "--api-port needs a value"; API_PORT="$2"; shift 2 ;;
    --timeout)  [ $# -ge 2 ] || die_usage "--timeout needs a value"; TIMEOUT="$2"; shift 2 ;;
    --interval) [ $# -ge 2 ] || die_usage "--interval needs a value"; INTERVAL="$2"; shift 2 ;;
    -h|--help)  usage; exit 0 ;;
    *)          die_usage "unknown argument: $1" ;;
  esac
done

is_uint() { case "$1" in ''|*[!0-9]*) return 1 ;; *) return 0 ;; esac; }
is_uint "$WEB_PORT" && [ "$WEB_PORT" -ge 1 ] && [ "$WEB_PORT" -le 65535 ] \
  || die_usage "invalid --web-port: $WEB_PORT"
is_uint "$API_PORT" && [ "$API_PORT" -ge 1 ] && [ "$API_PORT" -le 65535 ] \
  || die_usage "invalid --api-port: $API_PORT"
is_uint "$TIMEOUT"  && [ "$TIMEOUT" -ge 1 ]  || die_usage "invalid --timeout: $TIMEOUT"
is_uint "$INTERVAL" && [ "$INTERVAL" -ge 1 ] || die_usage "invalid --interval: $INTERVAL"
[ -n "$HOST" ] || die_usage "host must not be empty"

# HTTP probe: prefer curl, fall back to wget. Prints body on stdout,
# returns non-zero on connection error or HTTP >= 400.
if command -v curl >/dev/null 2>&1; then
  probe() { curl -fsS --max-time 5 "$1" 2>/dev/null; }
elif command -v wget >/dev/null 2>&1; then
  probe() { wget -q -T 5 -O - "$1" 2>/dev/null; }
else
  echo "ERROR: need curl or wget to run the smoke check." >&2
  exit 2
fi

WEB_URL="http://${HOST}:${WEB_PORT}/"
API_URL="http://${HOST}:${API_PORT}/health"

echo "Smoke demo: web ${WEB_URL}  api ${API_URL}  (timeout ${TIMEOUT}s, every ${INTERVAL}s)"

web_ok=0
api_ok=0
api_body=""
elapsed=0
attempt=0
while :; do
  attempt=$((attempt + 1))
  if [ "$web_ok" -eq 0 ] && probe "$WEB_URL" >/dev/null; then
    web_ok=1
    echo "  [ok] web  ${WEB_URL} (after ${elapsed}s)"
  fi
  if [ "$api_ok" -eq 0 ]; then
    if api_body="$(probe "$API_URL")"; then
      api_ok=1
      echo "  [ok] api  ${API_URL} (after ${elapsed}s) ${api_body}"
    fi
  fi
  if [ "$web_ok" -eq 1 ] && [ "$api_ok" -eq 1 ]; then
    echo "PASS: demo is up — open ${WEB_URL}"
    exit 0
  fi
  if [ "$elapsed" -ge "$TIMEOUT" ]; then
    break
  fi
  sleep "$INTERVAL"
  elapsed=$((elapsed + INTERVAL))
done

echo "FAIL: demo not ready after ${TIMEOUT}s (${attempt} attempts)" >&2
[ "$web_ok" -eq 1 ] || echo "  [FAIL] web  ${WEB_URL} — no successful HTTP response" >&2
[ "$api_ok" -eq 1 ] || echo "  [FAIL] api  ${API_URL} — no successful HTTP response" >&2
echo "Hint: check 'docker compose ps' and 'docker compose logs --tail=50 api web'." >&2
exit 1
