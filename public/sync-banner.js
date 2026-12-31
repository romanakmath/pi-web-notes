export const DRIFT_BEHIND_AFTER_MS = 10 * 60 * 1000;
export const STALE_CHECK_AFTER_MS = 15 * 60 * 1000;

function formatClock(iso) {
  if (!iso) return null;
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return null;
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function labelFor(source, name) {
  if (source === "local") return "Local notes";
  const raw = String(name || "server").trim();
  return raw ? raw[0].toUpperCase() + raw.slice(1) : "Server";
}

function describeIssue(source, status, nowMs) {
  if (!status || typeof status !== "object") return null;
  const state = status.state || "unknown";
  if (state === "unknown") return null;

  const label = labelFor(source, status.name);
  const sinceClock = formatClock(status.since);
  const lastOkClock = formatClock(status.lastOkAt);
  const checkedClock = formatClock(status.checkedAt);
  const files = Array.isArray(status.files) ? status.files.filter(Boolean) : [];
  const filePart = files.length ? `: ${files.slice(0, 3).join(", ")}${files.length > 3 ? ` (+${files.length - 3} more)` : ""}` : "";
  const errPart = status.error ? ` — ${status.error}` : "";
  const sincePart = sinceClock ? ` since ${sinceClock}` : "";
  const behind = Number(status.behindCount) || 0;
  const key = `${source}:${status.name || "local"}:${state}:${status.since || ""}:${status.error || ""}:${behind}`;

  if (state === "conflict") {
    return {
      key,
      severity: "error",
      text: `${label} sync conflict${sincePart}${filePart}${errPart}`,
    };
  }
  if (state === "merge_failed") {
    return {
      key,
      severity: "error",
      text: `${label} merge failed${sincePart}${errPart}`,
    };
  }
  if (state === "commit_failed") {
    return {
      key,
      severity: "error",
      text: `${label} commit failed${sincePart}${errPart}`,
    };
  }
  if (state === "fetch_failed") {
    return {
      key,
      severity: "warn",
      text: `${label} sync could not fetch updates${sincePart}${errPart}`,
    };
  }
  if (state === "push_failed") {
    return {
      key,
      severity: "warn",
      text: `${label} sync could not push updates${sincePart}${errPart}`,
    };
  }
  if (state === "unreachable") {
    return {
      key,
      severity: "warn",
      text: `Can't check ${label.toLowerCase()} sync status${sincePart}${errPart}`,
    };
  }

  if (state === "ok") {
    const lastOkTs = status.lastOkAt ? Date.parse(status.lastOkAt) : NaN;
    if (behind > 0 && (!Number.isFinite(lastOkTs) || nowMs - lastOkTs >= DRIFT_BEHIND_AFTER_MS)) {
      const noun = behind === 1 ? "update" : "updates";
      return {
        key,
        severity: "warn",
        text: `${label} ${behind} ${noun} behind${lastOkClock ? ` (last synced ${lastOkClock})` : ""}`,
      };
    }
    const checkedTs = status.checkedAt ? Date.parse(status.checkedAt) : NaN;
    if (Number.isFinite(checkedTs) && nowMs - checkedTs >= STALE_CHECK_AFTER_MS) {
      return {
        key,
        severity: "warn",
        text: `${label} sync hasn't run since ${checkedClock}`,
      };
    }
  }

  return null;
}

export function formatSyncIssues(payload, nowMs = Date.now()) {
  if (!payload || typeof payload !== "object") return [];
  const issues = [];
  const localIssue = describeIssue("local", payload.local, nowMs);
  if (localIssue) issues.push(localIssue);
  if (Array.isArray(payload.peers)) {
    for (const peer of payload.peers) {
      const peerIssue = describeIssue("peer", peer, nowMs);
      if (peerIssue) issues.push(peerIssue);
    }
  }
  return issues;
}
