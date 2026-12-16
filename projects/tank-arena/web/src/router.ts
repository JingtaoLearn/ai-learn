import type { GameVariant } from "../../src/shared/types";
import { isGameVariant, parseGameVariant } from "../../src/shared/variants";

export type TabKey = "arena" | "submit" | "tournament" | "leaderboard" | "prompts";

export interface AppRoute {
  tab: TabKey;
  variant: GameVariant;
  path: string;
  isLegacyPath: boolean;
  matchId?: string;
  strategyId?: string;
  tournamentId?: string;
  promptVersion?: string;
  round?: "all" | "initial" | "iterated";
}

/**
 * Builds a canonical path-scoped URL under `/games/:variant/...`.
 * Every internal link in the app MUST use this helper so game variants can never leak.
 */
export function gamePath(variant: GameVariant, subPath = "arena"): string {
  const cleanSub = subPath.replace(/^\/+/, "");
  return cleanSub ? `/games/${variant}/${cleanSub}` : `/games/${variant}/arena`;
}

export function tabToSegment(tab: TabKey): string {
  switch (tab) {
    case "arena":
      return "arena";
    case "submit":
      return "submit";
    case "tournament":
      return "tournaments";
    case "leaderboard":
      return "leaderboard";
    case "prompts":
      return "prompts";
  }
}

export function parseRoute(pathname: string, search: string): AppRoute {
  const clean = pathname.replace(/\/+$/, "") || "/";
  const params = new URLSearchParams(search);

  // 1. Canonical path-scoped URL: /games/:variant/...
  const gameMatch = clean.match(/^\/games\/([^/]+)(?:\/(.*))?$/);
  if (gameMatch && isGameVariant(gameMatch[1])) {
    const variant: GameVariant = gameMatch[1];
    const rest = (gameMatch[2] || "").replace(/\/+$/, "");
    return parseSubRoute(variant, rest, clean, params, false);
  }

  // 2. Legacy URLs (/, /arena, /matches/:id, /tournaments/:id, /submit, /leaderboard, /prompts)
  const fallbackVariant = parseGameVariant(params.get("variant"));
  const rest = clean.replace(/^\/+/, "");
  return parseSubRoute(fallbackVariant, rest, clean, params, true);
}

function parseSubRoute(
  variant: GameVariant,
  rest: string,
  fullPath: string,
  params: URLSearchParams,
  isLegacyPath: boolean
): AppRoute {
  if (rest.startsWith("matches/")) {
    const matchId = decodeURIComponent(rest.slice("matches/".length));
    return { tab: "arena", variant, path: fullPath, isLegacyPath, matchId };
  }
  if (rest === "submit") {
    return {
      tab: "submit",
      variant,
      path: fullPath,
      isLegacyPath,
      strategyId: params.get("strategy") || undefined
    };
  }
  if (rest === "tournaments") {
    return { tab: "tournament", variant, path: fullPath, isLegacyPath };
  }
  if (rest.startsWith("tournaments/")) {
    const tournamentId = decodeURIComponent(rest.slice("tournaments/".length));
    return { tab: "tournament", variant, path: fullPath, isLegacyPath, tournamentId };
  }
  if (rest === "leaderboard") {
    const r = params.get("round");
    return {
      tab: "leaderboard",
      variant,
      path: fullPath,
      isLegacyPath,
      promptVersion: params.get("promptVersion") || undefined,
      round: r === "initial" || r === "iterated" ? r : "all"
    };
  }
  if (rest === "prompts") {
    return { tab: "prompts", variant, path: fullPath, isLegacyPath };
  }
  return { tab: "arena", variant, path: fullPath, isLegacyPath };
}

export function navigateTo(url: string): void {
  if (window.location.pathname + window.location.search === url) return;
  window.history.pushState(null, "", url);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

export function replaceTo(url: string): void {
  if (window.location.pathname + window.location.search === url) return;
  window.history.replaceState(null, "", url);
  window.dispatchEvent(new PopStateEvent("popstate"));
}
