#!/bin/bash
# Install and load LaunchAgent co.roman.pi-web-notes (127.0.0.1:30142).
# Never touches or restarts com.agegr.pi-web (:30141).
set -euo pipefail
REPO="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$REPO/launch/co.roman.pi-web-notes.plist"
DST="${HOME}/Library/LaunchAgents/co.roman.pi-web-notes.plist"

mkdir -p "${HOME}/.pi/agent/logs" "${HOME}/Library/LaunchAgents"
chmod 755 "$REPO/bin/launch-notes.sh" "$REPO/bin/tailscale-serve-notes.sh"
cp "$SRC" "$DST"
chmod 644 "$DST"

UID_NUM="$(id -u)"
launchctl bootout "gui/${UID_NUM}/co.roman.pi-web-notes" 2>/dev/null || true
launchctl bootstrap "gui/${UID_NUM}" "$DST"
launchctl kickstart -k "gui/${UID_NUM}/co.roman.pi-web-notes"
echo "installed and started co.roman.pi-web-notes on http://127.0.0.1:30142/"
