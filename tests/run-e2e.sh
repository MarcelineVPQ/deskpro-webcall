#!/usr/bin/env bash
# End-to-end call test: serves the page with server.js on 127.0.0.1, then two
# headless Firefox sessions (fake camera/mic) join the same room and call each other.
#
#   tests/run-e2e.sh            signaling through the local server.js relay, no STUN
#   tests/run-e2e.sh ntfy       signaling through https://ntfy.sh, default STUN
#   tests/run-e2e.sh poll       ntfy.sh with polling forced (?transport=poll)
#   tests/run-e2e.sh fallback   local relay whose event stream is broken: the page must
#                               detect it, health-check the relay and switch to polling
#
# Needs: node, Firefox, geckodriver (GECKODRIVER=..., default: geckodriver or firefox.geckodriver).
set -euo pipefail
cd "$(dirname "$0")/.."

mode="${1:-local}"
gd="${GECKODRIVER:-$(command -v geckodriver || command -v firefox.geckodriver || true)}"
[ -n "$gd" ] || { echo "geckodriver not found (set GECKODRIVER)" >&2; exit 1; }

work="$(mktemp -d)"
pids=()
cleanup() {
  for p in "${pids[@]}"; do kill "$p" 2>/dev/null || true; done
  rm -rf "$work"
}
trap cleanup EXIT

# Throwaway cert for 127.0.0.1 (Firefox runs with acceptInsecureCerts).
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj "/CN=127.0.0.1" \
  -addext "subjectAltName=IP:127.0.0.1" -keyout "$work/key.pem" -out "$work/cert.pem" 2>/dev/null

port=18443
extra=()
[ "$mode" = fallback ] && extra=(--break-sse)
node server.js --port "$port" "${extra[@]}" --cert "$work/cert.pem" --key "$work/key.pem" > "$work/server.log" 2>&1 & pids+=($!)
"$gd" --port 4444 > "$work/gd1.log" 2>&1 & pids+=($!)
"$gd" --port 4445 > "$work/gd2.log" 2>&1 & pids+=($!)
for _ in $(seq 40); do
  curl -s localhost:4444/status | grep -q '"ready":true' && curl -s localhost:4445/status | grep -q '"ready":true' \
    && curl -sk "https://127.0.0.1:$port/" > /dev/null && break
  sleep 0.5
done

room="e2e-$RANDOM-$RANDOM"
case "$mode" in
  ntfy) url="https://127.0.0.1:$port/?room=$room" ;;
  poll) url="https://127.0.0.1:$port/?room=$room&transport=poll" ;;
  local|fallback) url="https://127.0.0.1:$port/?room=$room&signal=https://127.0.0.1:$port&stun=none" ;;
  *) echo "unknown mode: $mode" >&2; exit 2 ;;
esac
echo "page: $url"
timeout 180 node tests/e2e-firefox.mjs "$url"
