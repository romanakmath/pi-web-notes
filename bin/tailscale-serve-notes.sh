#!/bin/bash
# Optional phone access helper: mount /notes on the existing Tailscale Serve host
# pointing to pi-web-notes (127.0.0.1:30142), keeping `/` on pi-web (:30141).
# Does NOT restart pi-web.
set -euo pipefail
export PATH="/Applications/Tailscale.app/Contents/MacOS:/opt/homebrew/bin:/usr/sbin:/usr/bin:/bin"

if ! tailscale status >/dev/null 2>&1; then
  echo "Tailscale is not logged in." >&2
  exit 1
fi
if ! lsof -nP -iTCP:30142 -sTCP:LISTEN >/dev/null 2>&1; then
  echo "pi-web-notes is not listening on 127.0.0.1:30142" >&2
  echo "Start it with: $PWD/bin/install-launchagent.sh" >&2
  exit 1
fi

tailscale serve --bg --set-path /notes 30142
echo "Tailscale Serve status:"
tailscale serve status || true
