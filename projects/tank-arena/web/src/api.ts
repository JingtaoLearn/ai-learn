import type {
  ArenaRules,
  HeadToHeadCell,
  MatchReplay,
  MatchSummary,
  RatingEntry,
  StrategyRecord,
  TournamentSummary,
  ValidationReport
} from "../../src/shared/types";

export interface ApiSpec {
  version: string;
  requiredFunction: string;
  optionalFunction: string;
  limits: {
    maxCodeBytes: number;
    avgTickMs: number;
    peakTickMs: number;
    maxStrikes: number;
  };
  rules: ArenaRules;
  starterTemplate: string;
  aiPrompt: string;
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {};
  if (init?.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  const res = await fetch(url, {
    ...init,
    headers: { ...headers, ...(init?.headers || {}) }
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error((data as { error?: string }).error || `HTTP ${res.status}`) as Error & {
      status?: number;
      payload?: unknown;
    };
    err.status = res.status;
    err.payload = data;
    throw err;
  }
  return data as T;
}

export const api = {
  getSpec: () => request<ApiSpec>("/api/spec"),
  listStrategies: () => request<{ strategies: StrategyRecord[] }>("/api/strategies"),
  validateStrategy: (code: string) =>
    request<{ report: ValidationReport }>("/api/strategies/validate", {
      method: "POST",
      body: JSON.stringify({ code })
    }),
  createStrategy: (input: { name: string; author: string; description: string; code: string }) =>
    request<{ strategy: StrategyRecord; duplicate: boolean; report: ValidationReport }>("/api/strategies", {
      method: "POST",
      body: JSON.stringify(input)
    }),
  deleteStrategy: (id: string) =>
    request<{ ok: boolean }>(`/api/strategies/${encodeURIComponent(id)}`, { method: "DELETE" }),
  runMatch: (input: { strategyIds: string[]; seed?: number }) =>
    request<{ summary: MatchSummary; replay: MatchReplay }>("/api/matches", {
      method: "POST",
      body: JSON.stringify(input)
    }),
  listMatches: (limit = 30) => request<{ matches: MatchSummary[] }>(`/api/matches?limit=${limit}`),
  getMatch: (id: string) =>
    request<{ summary: MatchSummary; replay: MatchReplay }>(`/api/matches/${encodeURIComponent(id)}`),
  runTournament: (input: {
    name?: string;
    strategyIds: string[];
    mode: "1v1" | "ffa";
    seedCount: number;
    baseSeed?: number;
    swapSeats: boolean;
  }) =>
    request<{ tournament: TournamentSummary; matches: MatchSummary[] }>("/api/tournaments", {
      method: "POST",
      body: JSON.stringify(input)
    }),
  listTournaments: () => request<{ tournaments: TournamentSummary[] }>("/api/tournaments"),
  getLeaderboard: () =>
    request<{
      standings: RatingEntry[];
      matrix: Record<string, Record<string, HeadToHeadCell>>;
      totalMatches: number;
    }>("/api/leaderboard")
};
