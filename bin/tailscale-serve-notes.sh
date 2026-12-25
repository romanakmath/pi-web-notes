#!/bin/bash
# Optional phone access helper: mount /notes on the existing Tailscale Serve host
# pointing to pi-web-notes (127.0.0.1:30142), keeping `/` on pi-web (:30141).
# Does NOT restart pi-web.
#
# Usage: ./bin/tailscale-serve-notes.sh [https-port]
#   e.g. ./bin/tailscale-serve-notes.sh 8443   (default: 443)
set -euo pipefail
export PATH="/Applications/Tailscale.app/Contents/MacOS:/opt/homebrew/bin:/usr/local/bin:${PATH:-/usr/sbin:/usr/bin:/bin}"
HTTPS_PORT="${1:-}"

if ! tailscale status >/dev/null 2>&1; then
  echo "Tailscale is not logged in." >&2
  exit 1
fi

is_listening=0
if command -v lsof >/dev/null 2>&1; then
  lsof -nP -iTCP:30142 -sTCP:LISTEN >/dev/null 2>&1 && is_listening=1
elif command -v ss >/dev/null 2>&1; then
  ss -ltn | grep -q ':30142 ' && is_listening=1
else
  is_listening=1
fi
if (( ! is_listening )); then
  echo "pi-web-notes is not listening on 127.0.0.1:30142" >&2
  exit 1
fi

if [[ -n "$HTTPS_PORT" ]]; then
  tailscale serve --bg --https="${HTTPS_PORT}" --set-path /notes http://127.0.0.1:30142
else
  tailscale serve --bg --set-path /notes http://127.0.0.1:30142
fi
echo "Tailscale Serve status:"
tailscale serve status || true
