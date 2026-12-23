#!/usr/bin/env bash
# Calls a Render endpoint, waking the app first and retrying when Render says it is busy or asleep.
#   usage: call-render.sh <path> <json body>
# Needs env: RENDER_APP_URL, CRON_SECRET
# Retries only when the request clearly never started (no connection, 429, 502, 503, 504).
# A timeout or any other error is NOT retried, so a long sync is never started twice.
set -u
path="$1"; body="${2:-{\}}"
base="${RENDER_APP_URL%/}"

echo "Waking Render…"
for i in $(seq 1 12); do
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 60 "$base/api/images/feed/info" || true)
  echo "  wake try $i: HTTP $code"
  [ "$code" = "200" ] && break
  sleep 30
done

for attempt in $(seq 1 6); do
  code=$(curl -s -o response.txt -w '%{http_code}' -X POST "$base$path" \
    -H "Content-Type: application/json" -H "x-cron-secret: $CRON_SECRET" \
    -d "$body" --max-time 7200 --no-buffer || true)
  [ -z "$code" ] && code=000
  echo "POST $path attempt $attempt: HTTP $code"
  cat response.txt; echo
  case "$code" in
    2??) exit 0 ;;
    000|429|502|503|504)
      [ "$attempt" = "6" ] && break
      echo "Render not ready — waiting 90 seconds, then trying again"; sleep 90 ;;
    *) exit 1 ;;
  esac
done
echo "Gave up after retries"; exit 1
