#!/bin/bash
set -euo pipefail
export PATH="/opt/homebrew/bin:/Applications/Tailscale.app/Contents/MacOS:/usr/local/bin:${PATH:-/usr/sbin:/usr/bin:/bin}"
REPO="$(cd "$(dirname "$0")/.." && pwd)"

# Optional Tailscale MagicDNS host so /notes/ works cleanly on phone later.
# Skips appending the bare hostname when NOTES_ALLOWED_HOSTS already lists it
# (with or without a port, e.g. host.ts.net:8443).
PYTHON_BIN="$(command -v python3 || true)"
if command -v tailscale >/dev/null 2>&1 && [[ -n "$PYTHON_BIN" ]]; then
  dns_name="$(tailscale status --json 2>/dev/null | "$PYTHON_BIN" -c 'import json,sys
try:
  d=json.load(sys.stdin)
  print(((d.get("Self") or {}).get("DNSName") or "").strip().strip("."))
except Exception:
  pass
' 2>/dev/null || true)"
  if [[ -n "${dns_name}" ]]; then
    case ",${NOTES_ALLOWED_HOSTS:-}," in
      *,"${dns_name}",*|*,"${dns_name}:"*) ;;
      *)
        if [[ -n "${NOTES_ALLOWED_HOSTS:-}" ]]; then
          export NOTES_ALLOWED_HOSTS="${NOTES_ALLOWED_HOSTS},${dns_name}"
        else
          export NOTES_ALLOWED_HOSTS="${dns_name}"
        fi ;;
    esac
  fi
fi

NODE_BIN="$(command -v node)"
cd "$REPO"
exec "$NODE_BIN" server/main.mjs
