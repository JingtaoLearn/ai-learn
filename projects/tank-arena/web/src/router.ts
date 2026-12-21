import type { GameVariant, LeaderboardScope } from "../../src/shared/types";
import { ENV_ID_PUBLIC, isGameVariant, isValidEnvId, parseGameVariant } from "../../src/shared/variants";

export type TabKey = "hub" | "arena" | "submit" | "tournament" | "leaderboard" | "prompts" | "eval";

export interface AppRoute {
  envId: string;
  consoleToken?: string;
  tab: TabKey;
  variant: GameVariant;
  inferVariant?: boolean;
  path: string;
  isLegacyPath: boolean;
  matchId?: string;
  strategyId?: string;
  tournamentId?: string;
  promptVersion?: string;
  round?: "all" | "initial" | "iterated";
  /** Leaderboard games; absent lets the server choose. */
  games?: LeaderboardScope;
}

/**
 * Builds a canonical Platform Hub URL: `/` for `public`, or `/env/:envId` for a specific environment.
 */
export function hubPath(envId?: string): string {
  if (!envId || envId === ENV_ID_PUBLIC) return "/";
  return `/env/${envId}`;
}

/**
 * Builds a canonical env-first path: `/env/:envId/games/:variant/:subPath`
 * (or `/env/:envId/eval?variant=:variant` for the Auto Eval dashboard).
 */
export function envGamePath(envId: string, variant: GameVariant, subPath = "arena"): string {
  const cleanSub = subPath.replace(/^\/+/, "");
  if (cleanSub === "eval") {
    return `/env/${envId}/eval?variant=${variant}`;
  }
  return cleanSub ? `/env/${envId}/games/${variant}/${cleanSub}` : `/env/${envId}/games/${variant}/arena`;
}

/**
 * The Eval dashboard URL that makes the route follow the experiment's own game, or null if it already does.
 * An explicit `?variant=` can come from another game's workspace link, so the experiment wins.
 */
export function experimentEvalPath(route: AppRoute, experimentVariant: GameVariant): string | null {
  if (route.tab !== "eval" || route.consoleToken) return null;
  if (route.variant === experimentVariant && !route.inferVariant) return null;
  return envGamePath(route.envId, experimentVariant, "eval");
}

/**
 * Backward-compatible helper that reads current envId from URL pathname.
 */
export function gamePath(variant: GameVariant, subPath = "arena", envId?: string): string {
  const resolvedEnv = envId || parseRoute(window.location.pathname, window.location.search).envId;
  return envGamePath(resolvedEnv, variant, subPath);
}

export function tabToSegment(tab: TabKey): string {
  switch (tab) {
    case "hub":
      return "";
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
    case "eval":
      return "eval";
  }
}

export function parseRoute(pathname: string, search: string): AppRoute {
  const clean = pathname.replace(/\/+$/, "") || "/";
  const params = new URLSearchParams(search);

  // 0. Platform Hub (root `/` or bare `/env/:envId`) — select environment & game scope
  if (clean === "/") {
    return {
      envId: ENV_ID_PUBLIC,
      tab: "hub",
      variant: parseGameVariant(params.get("variant")),
      path: "/",
      isLegacyPath: false
    };
  }

  // 1. Private 64-hex Auto Eval Management Console: /console/:token
  const consoleMatch = clean.match(/^\/console\/([0-9a-f]{64})$/i);
  if (consoleMatch) {
    return {
      envId: ENV_ID_PUBLIC,
      consoleToken: consoleMatch[1].toLowerCase(),
      tab: "eval",
      variant: parseGameVariant(params.get("variant")),
      path: clean,
      isLegacyPath: false
    };
  }

  // 2. Canonical env-first URL: /env/:envId/eval OR /env/:envId/games/:variant/... OR /env/:envId
  const envEvalMatch = clean.match(/^\/env\/([^/]+)\/eval$/);
  if (envEvalMatch && isValidEnvId(envEvalMatch[1].toLowerCase())) {
    return {
      envId: envEvalMatch[1].toLowerCase(),
      tab: "eval",
      variant: parseGameVariant(params.get("variant")),
      inferVariant: !isGameVariant(params.get("variant")),
      path: clean,
      isLegacyPath: false
    };
  }

  const envGameMatch = clean.match(/^\/env\/([^/]+)\/games\/([^/]+)(?:\/(.*))?$/);
  if (envGameMatch && isValidEnvId(envGameMatch[1].toLowerCase()) && isGameVariant(envGameMatch[2])) {
    const envId = envGameMatch[1].toLowerCase();
    const variant: GameVariant = envGameMatch[2];
    const rest = (envGameMatch[3] || "").replace(/\/+$/, "");
    return parseSubRoute(envId, variant, rest, clean, params, false);
  }

  const envBareMatch = clean.match(/^\/env\/([^/]+)$/);
  if (envBareMatch && isValidEnvId(envBareMatch[1].toLowerCase())) {
    return {
      envId: envBareMatch[1].toLowerCase(),
      tab: "hub",
      variant: parseGameVariant(params.get("variant")),
      path: clean,
      isLegacyPath: false
    };
  }

  // 2. Legacy `/games/:variant/...` -> auto-canonicalize under env=public
  const gameMatch = clean.match(/^\/games\/([^/]+)(?:\/(.*))?$/);
  if (gameMatch && isGameVariant(gameMatch[1])) {
    const variant: GameVariant = gameMatch[1];
    const rest = (gameMatch[2] || "").replace(/\/+$/, "");
    return parseSubRoute(ENV_ID_PUBLIC, variant, rest, clean, params, true);
  }

  // 3. Legacy root `/eval` -> `/env/public/eval`
  if (clean === "/eval") {
    return {
      envId: ENV_ID_PUBLIC,
      tab: "eval",
      variant: parseGameVariant(params.get("variant")),
      path: clean,
      isLegacyPath: true
    };
  }

  // 4. Legacy bare paths (/, /arena, /matches/:id, /tournaments/:id, /submit, /leaderboard, /prompts)
  const fallbackVariant = parseGameVariant(params.get("variant"));
  const rest = clean.replace(/^\/+/, "");
  return parseSubRoute(ENV_ID_PUBLIC, fallbackVariant, rest, clean, params, true);
}

function parseSubRoute(
  envId: string,
  variant: GameVariant,
  rest: string,
  fullPath: string,
  params: URLSearchParams,
  isLegacyPath: boolean
): AppRoute {
  if (rest.startsWith("matches/")) {
    const matchId = decodeURIComponent(rest.slice("matches/".length));
    return { envId, tab: "arena", variant, path: fullPath, isLegacyPath, matchId };
  }
  if (rest === "submit") {
    return {
      envId,
      tab: "submit",
      variant,
      path: fullPath,
      isLegacyPath,
      strategyId: params.get("strategy") || undefined
    };
  }
  if (rest === "tournaments") {
    return { envId, tab: "tournament", variant, path: fullPath, isLegacyPath };
  }
  if (rest.startsWith("tournaments/")) {
    const tournamentId = decodeURIComponent(rest.slice("tournaments/".length));
    return { envId, tab: "tournament", variant, path: fullPath, isLegacyPath, tournamentId };
  }
  if (rest === "leaderboard") {
    const r = params.get("round");
    const g = params.get("games");
    return {
      envId,
      tab: "leaderboard",
      variant,
      path: fullPath,
      isLegacyPath,
      promptVersion: params.get("promptVersion") || undefined,
      round: r === "initial" || r === "iterated" ? r : "all",
      ...(g === "final" || g === "all" ? { games: g } : {})
    };
  }
  if (rest === "prompts") {
    return { envId, tab: "prompts", variant, path: fullPath, isLegacyPath };
  }
  return { envId, tab: "arena", variant, path: fullPath, isLegacyPath };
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
