import type {
  ArenaRules,
  ComputeStatusResponse,
  GameVariant,
  HeadToHeadCell,
  MatchReplay,
  MatchSummary,
  PromptKind,
  PromptRecord,
  RatingEntry,
  SparringReport,
  StrategyAnalysisReport,
  StrategyRecord,
  TacticalRules,
  TournamentSummary,
  ValidationReport
} from "../../src/shared/types";
import { hydrateMatchReplay } from "../../src/engine/hydrateReplay";

export interface ApiSpec {
  version: string;
  gameVariant: GameVariant;
  versionFormat: string;
  activePromptVersion: string;
  activeIteratePromptVersion: string;
  llmsTxtUrl: string;
  llmsIterateTxtUrl: string;
  bootstrapPrompt: string;
  requiredFunction: string;
  optionalFunction: string;
  limits: {
    maxCodeBytes: number;
    avgTickMs: number;
    peakTickMs: number;
    maxStrikes: number;
  };
  rules: ArenaRules | TacticalRules;
  starterTemplate: string;
  aiPrompt: string;
}

export interface SubmissionReceipt {
  id: string;
  gameVariant: GameVariant;
  name: string;
  version: string;
  iterationRound: number;
  parentStrategyId: string | null;
  basedOnTournamentId: string | null;
  model: string;
  author: string;
  agentHarness: string;
  promptVersion: string;
  avgTickMs: number;
  maxTickMs: number;
  viewUrl: string;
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
  getSpec: (variant: GameVariant = "classic", signal?: AbortSignal) =>
    request<ApiSpec>(`/api/games/${encodeURIComponent(variant)}/spec`, { signal }),
  listPrompts: (variant: GameVariant = "classic", kind?: PromptKind, signal?: AbortSignal) => {
    const qs = kind ? `?kind=${encodeURIComponent(kind)}` : "";
    return request<{
      gameVariant: GameVariant;
      activeVersion: string;
      activeInitialVersion: string;
      activeIterateVersion: string;
      llmsTxtUrl: string;
      llmsIterateTxtUrl: string;
      bootstrapPrompt: string;
      prompts: PromptRecord[];
    }>(`/api/games/${encodeURIComponent(variant)}/prompts${qs}`, { signal });
  },
  createPrompt: (input: {
    gameVariant: GameVariant;
    kind: PromptKind;
    title: string;
    changelog: string;
    content: string;
    activate?: boolean;
  }) =>
    request<{ prompt: PromptRecord }>("/api/prompts", {
      method: "POST",
      body: JSON.stringify(input)
    }),
  activatePrompt: (version: string) =>
    request<{ prompt: PromptRecord }>(`/api/prompts/${encodeURIComponent(version)}/activate`, {
      method: "POST"
    }),
  listStrategies: (
    filters?: { variant?: GameVariant; promptVersion?: string; model?: string },
    signal?: AbortSignal
  ) => {
    const variant = filters?.variant || "classic";
    const q = new URLSearchParams();
    if (filters?.promptVersion) q.set("promptVersion", filters.promptVersion);
    if (filters?.model) q.set("model", filters.model);
    const qs = q.toString();
    return request<{ strategies: StrategyRecord[] }>(
      `/api/games/${encodeURIComponent(variant)}/strategies${qs ? `?${qs}` : ""}`,
      { signal }
    );
  },
  getStrategy: (id: string, includeCode = true) =>
    request<{ strategy: StrategyRecord }>(
      `/api/strategies/${encodeURIComponent(id)}${includeCode ? "?includeCode=1" : ""}`
    ),
  getStrategyAnalysis: (id: string, tournamentId?: string) => {
    const qs = tournamentId ? `?tournamentId=${encodeURIComponent(tournamentId)}` : "";
    return request<{ analysis: StrategyAnalysisReport; iterateBootstrapPrompt: string }>(
      `/api/strategies/${encodeURIComponent(id)}/analysis${qs}`
    );
  },
  validateStrategy: (code: string, gameVariant: GameVariant = "classic") =>
    request<{ report: ValidationReport }>("/api/strategies/validate", {
      method: "POST",
      body: JSON.stringify({ code, gameVariant })
    }),
  runSparring: (input: {
    gameVariant: GameVariant;
    code: string;
    opponentIds?: string[];
    seeds?: number[];
    swapSeats?: boolean;
    maxTicks?: number;
  }) =>
    request<{ report: SparringReport }>("/api/strategies/sparring", {
      method: "POST",
      body: JSON.stringify(input)
    }),
  createStrategy: (input: {
    gameVariant: GameVariant;
    name: string;
    model: string;
    author: string;
    agentHarness: string;
    promptVersion: string;
    parentStrategyId?: string;
    basedOnTournamentId?: string;
    iterationNotes?: string;
    description: string;
    code: string;
  }) =>
    request<{
      strategy: StrategyRecord;
      duplicate: boolean;
      report: ValidationReport;
      receipt: SubmissionReceipt;
    }>("/api/strategies", {
      method: "POST",
      body: JSON.stringify(input)
    }),
  updateStrategy: (
    id: string,
    patch: {
      name?: string;
      model?: string;
      author?: string;
      agentHarness?: string;
      description?: string;
      iterationNotes?: string;
    }
  ) =>
    request<{ strategy: StrategyRecord }>(`/api/strategies/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch)
    }),
  deleteStrategy: (id: string) =>
    request<{ ok: boolean }>(`/api/strategies/${encodeURIComponent(id)}`, { method: "DELETE" }),
  runMatch: (input: { strategyIds: string[]; seed?: number }) =>
    request<{ summary: MatchSummary; replay: MatchReplay }>("/api/matches", {
      method: "POST",
      body: JSON.stringify(input)
    }),
  listMatches: (limit = 30, variant: GameVariant = "classic", signal?: AbortSignal) =>
    request<{ matches: MatchSummary[] }>(
      `/api/games/${encodeURIComponent(variant)}/matches?limit=${limit}`,
      { signal }
    ),
  getMatch: async (id: string, signal?: AbortSignal) => {
    const res = await request<{ summary: MatchSummary; replay: MatchReplay }>(
      `/api/matches/${encodeURIComponent(id)}?compact=1`,
      { signal }
    );
    return { summary: res.summary, replay: hydrateMatchReplay(res.replay) };
  },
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
  listTournaments: (variant: GameVariant = "classic", signal?: AbortSignal) =>
    request<{ tournaments: TournamentSummary[] }>(
      `/api/games/${encodeURIComponent(variant)}/tournaments`,
      { signal }
    ),
  getTournament: (id: string, signal?: AbortSignal) =>
    request<{ tournament: TournamentSummary; matches: MatchSummary[] }>(
      `/api/tournaments/${encodeURIComponent(id)}`,
      { signal }
    ),
  getComputeStatus: (signal?: AbortSignal) =>
    request<ComputeStatusResponse>("/api/compute/status", { signal }),
  getLeaderboard: (
    variant: GameVariant = "classic",
    promptVersion?: string,
    round?: "all" | "initial" | "iterated",
    signal?: AbortSignal
  ) => {
    const q = new URLSearchParams();
    if (promptVersion) q.set("promptVersion", promptVersion);
    if (round && round !== "all") q.set("round", round);
    const qs = q.toString();
    return request<{
      standings: RatingEntry[];
      matrix: Record<string, Record<string, HeadToHeadCell>>;
      totalMatches: number;
      promptVersion: string | null;
      round: string;
      availablePromptVersions: string[];
    }>(`/api/games/${encodeURIComponent(variant)}/leaderboard${qs ? `?${qs}` : ""}`, { signal });
  }
};
