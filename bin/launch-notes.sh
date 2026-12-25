#!/bin/bash
set -euo pipefail
export HOME="${HOME:-/Users/roman}"
export PATH="/opt/homebrew/bin:/Applications/Tailscale.app/Contents/MacOS:/usr/sbin:/usr/bin:/bin"
REPO="$(cd "$(dirname "$0")/.." && pwd)"

# Optional Tailscale MagicDNS host so /notes/ works cleanly on phone later.
if command -v tailscale >/dev/null 2>&1; then
  dns_name="$(tailscale status --json 2>/dev/null | /usr/bin/python3 -c 'import json,sys
try:
  d=json.load(sys.stdin)
  print(((d.get("Self") or {}).get("DNSName") or "").strip().strip("."))
except Exception:
  pass
' 2>/dev/null || true)"
  if [[ -n "${dns_name}" ]]; then
    if [[ -n "${NOTES_ALLOWED_HOSTS:-}" ]]; then
      export NOTES_ALLOWED_HOSTS="${NOTES_ALLOWED_HOSTS},${dns_name}"
    else
      export NOTES_ALLOWED_HOSTS="${dns_name}"
    fi
  fi
fi

cd "$REPO"
exec /opt/homebrew/bin/node server/main.mjs
