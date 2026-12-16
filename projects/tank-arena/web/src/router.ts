export type TabKey = "arena" | "submit" | "tournament" | "leaderboard" | "prompts";

export interface AppRoute {
  tab: TabKey;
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

  if (clean.startsWith("/matches/")) {
    const matchId = decodeURIComponent(clean.slice("/matches/".length));
    return { tab: "arena", path: clean, matchId };
  }
  if (clean === "/submit") {
    return {
      tab: "submit",
      path: clean,
      strategyId: params.get("strategy") || undefined
    };
  }
  if (clean === "/tournaments") {
    return { tab: "tournament", path: clean };
  }
  if (clean.startsWith("/tournaments/")) {
    const tournamentId = decodeURIComponent(clean.slice("/tournaments/".length));
    return { tab: "tournament", path: clean, tournamentId };
  }
  if (clean === "/leaderboard") {
    const r = params.get("round");
    return {
      tab: "leaderboard",
      path: clean,
      promptVersion: params.get("promptVersion") || undefined,
      round: r === "initial" || r === "iterated" ? r : "all"
    };
  }
  if (clean === "/prompts") {
    return { tab: "prompts", path: clean };
  }
  return { tab: "arena", path: clean === "/arena" ? "/arena" : "/" };
}

export function navigateTo(url: string): void {
  if (window.location.pathname + window.location.search === url) return;
  window.history.pushState(null, "", url);
  window.dispatchEvent(new PopStateEvent("popstate"));
}
