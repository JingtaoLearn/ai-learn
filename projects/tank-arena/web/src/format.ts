/**
 * Smart display utilities for long strategy names (e.g. `Copilot-GPT6Luna-01`,
 * `ClaudeCode-Opus46-ShadowPincer`) across tables, matrix headers, badges, and canvases.
 */

/**
 * Strips trailing ` (YYYYMMDD-HHMMSS)` timestamp suffix from `winnerName`
 * so match result badges stay crisp and readable.
 */
export function stripVersionSuffix(label: string | null | undefined): string {
  if (!label) return "";
  return label.replace(/\s*\(\d{8}-\d{6}\)\s*$/, "").trim();
}

/**
 * Produces a compact, still-identifiable label for ultra-tight slots
 * (e.g., canvas tank tags, H2H matrix column headers).
 * Always pair with `title={fullName}` on HTML elements so hovering reveals the full string.
 */
export function shortStrategyName(name: string, maxLen = 18): string {
  const clean = (name || "").trim();
  if (clean.length <= maxLen) return clean;

  // Preserve leading agent hint + trailing model/index when hyphenated (e.g. Copilot-Gemini4Neon-01 -> Cop·Gemini4Neon-01)
  const parts = clean.split("-").filter(Boolean);
  if (parts.length >= 3) {
    const tail = parts.slice(1).join("-");
    const prefix = parts[0].slice(0, 3);
    const candidate = `${prefix}·${tail}`;
    if (candidate.length <= maxLen) return candidate;
  }

  return `${clean.slice(0, Math.max(4, maxLen - 1))}…`;
}

/**
 * Truncates text cleanly to fit inside a given canvas pixel width using `ctx.measureText`.
 */
export function fitCanvasText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let lo = 1;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (ctx.measureText(`${text.slice(0, mid)}…`).width <= maxWidth) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return `${text.slice(0, lo)}…`;
}
