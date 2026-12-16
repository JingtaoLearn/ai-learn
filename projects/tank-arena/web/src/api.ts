import type {
  ArenaRules,
  ComputeStatusResponse,
  HeadToHeadCell,
  MatchReplay,
  MatchSummary,
  PromptKind,
  PromptRecord,
  RatingEntry,
  SparringReport,
  StrategyAnalysisReport,
  StrategyRecord,
  TournamentSummary,
  ValidationReport
} from "../../src/shared/types";

export interface ApiSpec {
  version: string;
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
  rules: ArenaRules;
  starterTemplate: string;
  aiPrompt: string;
}

export interface SubmissionReceipt {
  id: string;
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
  getSpec: () => request<ApiSpec>("/api/spec"),
  listPrompts: (kind?: PromptKind) =>
    request<{
      activeVersion: string;
      activeInitialVersion: string;
      activeIterateVersion: string;
      llmsTxtUrl: string;
      llmsIterateTxtUrl: string;
      bootstrapPrompt: string;
      prompts: PromptRecord[];
    }>(`/api/prompts${kind ? `?kind=${encodeURIComponent(kind)}` : ""}`),
  createPrompt: (input: {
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
  listStrategies: (filters?: { promptVersion?: string; model?: string }) => {
    const q = new URLSearchParams();
    if (filters?.promptVersion) q.set("promptVersion", filters.promptVersion);
    if (filters?.model) q.set("model", filters.model);
    const qs = q.toString();
    return request<{ strategies: StrategyRecord[] }>(`/api/strategies${qs ? `?${qs}` : ""}`);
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
  validateStrategy: (code: string) =>
    request<{ report: ValidationReport }>("/api/strategies/validate", {
      method: "POST",
      body: JSON.stringify({ code })
    }),
  runSparring: (input: {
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
  getTournament: (id: string) =>
    request<{ tournament: TournamentSummary; matches: MatchSummary[] }>(
      `/api/tournaments/${encodeURIComponent(id)}`
    ),
  getComputeStatus: () => request<ComputeStatusResponse>("/api/compute/status"),
  getLeaderboard: (promptVersion?: string, round?: "all" | "initial" | "iterated") => {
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
    }>(`/api/leaderboard${qs ? `?${qs}` : ""}`);
  }
};
