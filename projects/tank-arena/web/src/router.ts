import type { GameVariant } from "../../src/shared/types";

export type TabKey = "arena" | "submit" | "tournament" | "leaderboard" | "prompts";

export interface AppRoute {
  tab: TabKey;
  variant: GameVariant;
  path: string;
  matchId?: string;
  strategyId?: string;
  tournamentId?: string;
  promptVersion?: string;
  round?: "all" | "initial" | "iterated";
}

export function parseRoute(pathname: string, search: string): AppRoute {
  const clean = pathname.replace(/\/+$/, "") || "/";
  const params = new URLSearchParams(search);
  const variant: GameVariant = params.get("variant") === "tactical-fog" ? "tactical-fog" : "classic";

  if (clean.startsWith("/matches/")) {
    const matchId = decodeURIComponent(clean.slice("/matches/".length));
    return { tab: "arena", variant, path: clean, matchId };
  }
  if (clean === "/submit") {
    return {
      tab: "submit",
      variant,
      path: clean,
      strategyId: params.get("strategy") || undefined
    };
  }
  if (clean === "/tournaments") {
    return { tab: "tournament", variant, path: clean };
  }
  if (clean.startsWith("/tournaments/")) {
    const tournamentId = decodeURIComponent(clean.slice("/tournaments/".length));
    return { tab: "tournament", variant, path: clean, tournamentId };
  }
  if (clean === "/leaderboard") {
    const r = params.get("round");
    return {
      tab: "leaderboard",
      variant,
      path: clean,
      promptVersion: params.get("promptVersion") || undefined,
      round: r === "initial" || r === "iterated" ? r : "all"
    };
  }
  if (clean === "/prompts") {
    return { tab: "prompts", variant, path: clean };
  }
  return { tab: "arena", variant, path: clean === "/arena" ? "/arena" : "/" };
}

export function withVariant(url: string, variant: GameVariant): string {
  if (variant !== "tactical-fog") return url;
  if (url.includes("variant=")) return url;
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}variant=tactical-fog`;
}

export function navigateTo(url: string): void {
  if (window.location.pathname + window.location.search === url) return;
  window.history.pushState(null, "", url);
  window.dispatchEvent(new PopStateEvent("popstate"));
}
