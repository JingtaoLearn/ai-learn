import React from "react";

interface Props {
  /** True when live auto-refresh polling is actively running and healthy. */
  active: boolean;
  /** Polling interval in seconds (e.g. 1.5, 3, 6). */
  intervalSec: number;
  /** Epoch ms of the most recent successful poll response. */
  lastSyncedAt?: number | null;
  /** Label displayed when active is false (default: "Auto-refresh off"). */
  inactiveLabel?: string;
}

function formatClock(ms: number): string {
  try {
    return new Date(ms).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false
    });
  } catch {
    return "";
  }
}

export const LiveRefreshBadge: React.FC<Props> = ({
  active,
  intervalSec,
  lastSyncedAt,
  inactiveLabel = "Auto-refresh off"
}) => {
  const clock = lastSyncedAt ? formatClock(lastSyncedAt) : "";
  const title = active
    ? `Auto-refreshing every ${intervalSec}s${clock ? ` · Last synced ${clock}` : ""}`
    : `${inactiveLabel}${clock ? ` · Last synced ${clock}` : ""}`;

  return (
    <span
      className={`live-refresh-badge mono ${active ? "is-live" : "is-idle"}`}
      role="status"
      aria-live="polite"
      title={title}
    >
      <span className="live-refresh-dot-wrap" aria-hidden="true">
        {active && <span className="live-refresh-ring" />}
        <span className="live-refresh-dot" />
      </span>
      <span className="live-refresh-text">
        {active ? `Live · ${intervalSec}s` : inactiveLabel}
      </span>
      {clock && <span className="live-refresh-time">{clock}</span>}
    </span>
  );
};
