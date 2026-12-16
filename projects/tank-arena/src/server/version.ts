/**
 * Formats a Date into `YYYYMMDD-HHMMSS` using Asia/Shanghai (UTC+8) wall time.
 */
export function formatTimestampVersion(date: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  }).formatToParts(date);

  const map: Record<string, string> = {};
  for (const p of parts) {
    map[p.type] = p.value;
  }
  const hh = map.hour === "24" ? "00" : map.hour;
  return `${map.year}${map.month}${map.day}-${hh}${map.minute}${map.second}`;
}

/**
 * Generates a unique `YYYYMMDD-HHMMSS` version string, advancing by 1 second on collision.
 */
export function nextUniqueVersion(existing: Set<string>, now: Date = new Date()): string {
  let ms = now.getTime();
  for (let i = 0; i < 60; i++) {
    const candidate = formatTimestampVersion(new Date(ms));
    if (!existing.has(candidate)) {
      return candidate;
    }
    ms += 1000;
  }
  return formatTimestampVersion(new Date(ms));
}
