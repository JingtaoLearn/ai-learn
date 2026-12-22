import type {
  ArenaRules,
  ComputeStatusResponse,
  EnvironmentRecord,
  EvalCli,
  EvalCompetitorInput,
  EvalExperimentRecord,
  EvalPiCatalog,
  EvalRunnerMemory,
  EvalSkillInfo,
  EvalTarget,
  GameVariant,
  HeadToHeadCell,
  LeaderboardScope,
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
import { ENV_ID_PUBLIC } from "../../src/shared/variants";
import { hydrateMatchReplay } from "../../src/engine/hydrateReplay";
import { parseRoute } from "./router";
import { getRememberedConsoleToken } from "./storage";

export interface ApiSpec {
  version: string;
  envId: string;
  blindMode: boolean;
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
  /** This requester's tournament field; absent from servers before 48-entry tournaments. */
  tournamentLimits?: { maxStrategies: number; maxGames: number | null };
  starterTemplate: string;
  aiPrompt: string;
}

export interface SubmissionReceipt {
  id: string;
  envId: string;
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

export interface EvalRunnerStatus {
  online: boolean;
  passcodeRequired: boolean;
  runner: {
    runnerId: string;
    hostname: string;
    models: string[];
    clis: string[];
    modelClis?: Record<string, EvalCli[]>;
    catalogAt?: number;
    piCatalog?: EvalPiCatalog;
    /** Harnesses whose images can mount eval skills. */
    skillClis?: EvalCli[];
    /** Console status only. */
    memory?: EvalRunnerMemory;
    busy: boolean;
    activeEvalId: string | null;
    lastSeenAt: string;
  } | null;
}

type RunnerView = Pick<EvalRunnerStatus, "online" | "runner">;

export interface EvalConsoleStatus extends RunnerView {
  runners?: { cloud: RunnerView; local?: RunnerView };
  experiments: EvalExperimentRecord[];
}

export interface EvalExperimentRunnerStatus {
  online: boolean;
  busy: boolean;
  providersReady: boolean;
}

export interface EvalLaunchInput {
  executionTarget: EvalTarget;
  name?: string;
  gameVariant: GameVariant;
  totalRounds: number;
  feedbackGamesPerStrategy: number;
  finalGamesPerStrategy: number;
  swapSeats: boolean;
  concurrency: number;
  sandboxCpus?: number;
  sandboxMemoryGb?: number;
  timeoutSec: number;
  maxTotalCostUsd: number;
  competitors: EvalCompetitorInput[];
}

function currentEnv(explicit?: string): string {
  if (explicit) return explicit;
  if (typeof window !== "undefined") {
    return parseRoute(window.location.pathname, window.location.search).envId;
  }
  return ENV_ID_PUBLIC;
}

export function envPrefix(envId?: string): string {
  return `/api/env/${encodeURIComponent(currentEnv(envId))}`;
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {};
  if (init?.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  const consoleToken = getRememberedConsoleToken();
  if (consoleToken && url.startsWith("/api/env/")) {
    headers["X-Eval-Console-Token"] = consoleToken;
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
  getEnvironment: (envId: string, signal?: AbortSignal) =>
    request<{ environment: EnvironmentRecord; experiment: EvalExperimentRecord | null }>(
      `/api/env/${encodeURIComponent(envId)}`,
      { signal }
    ),
  getSpec: (variant: GameVariant = "classic", signal?: AbortSignal, envId?: string) =>
    request<ApiSpec>(`${envPrefix(envId)}/games/${encodeURIComponent(variant)}/spec`, { signal }),
  listPrompts: (variant: GameVariant = "classic", kind?: PromptKind, signal?: AbortSignal, envId?: string) => {
    const qs = kind ? `?kind=${encodeURIComponent(kind)}` : "";
    return request<{
      envId: string;
      gameVariant: GameVariant;
      activeVersion: string;
      activeInitialVersion: string;
      activeIterateVersion: string;
      llmsTxtUrl: string;
      llmsIterateTxtUrl: string;
      bootstrapPrompt: string;
      prompts: PromptRecord[];
    }>(`${envPrefix(envId)}/games/${encodeURIComponent(variant)}/prompts${qs}`, { signal });
  },
  createPrompt: (
    input: {
      gameVariant: GameVariant;
      kind: PromptKind;
      title: string;
      changelog: string;
      content: string;
      activate?: boolean;
    },
    envId?: string
  ) =>
    request<{ prompt: PromptRecord }>(`${envPrefix(envId)}/prompts`, {
      method: "POST",
      body: JSON.stringify(input)
    }),
  activatePrompt: (version: string, envId?: string) =>
    request<{ prompt: PromptRecord }>(`${envPrefix(envId)}/prompts/${encodeURIComponent(version)}/activate`, {
      method: "POST"
    }),
  listStrategies: (
    filters?: { envId?: string; variant?: GameVariant; promptVersion?: string; model?: string },
    signal?: AbortSignal
  ) => {
    const variant = filters?.variant || "classic";
    const q = new URLSearchParams();
    if (filters?.promptVersion) q.set("promptVersion", filters.promptVersion);
    if (filters?.model) q.set("model", filters.model);
    const qs = q.toString();
    return request<{ strategies: StrategyRecord[] }>(
      `${envPrefix(filters?.envId)}/games/${encodeURIComponent(variant)}/strategies${qs ? `?${qs}` : ""}`,
      { signal }
    );
  },
  getStrategy: (id: string, includeCode = true, envId?: string) =>
    request<{ strategy: StrategyRecord }>(
      `${envPrefix(envId)}/strategies/${encodeURIComponent(id)}${includeCode ? "?includeCode=1" : ""}`
    ),
  getStrategyAnalysis: (id: string, tournamentId?: string, envId?: string) => {
    const qs = tournamentId ? `?tournamentId=${encodeURIComponent(tournamentId)}` : "";
    return request<{ analysis: StrategyAnalysisReport; iterateBootstrapPrompt: string }>(
      `${envPrefix(envId)}/strategies/${encodeURIComponent(id)}/analysis${qs}`
    );
  },
  validateStrategy: (code: string, gameVariant: GameVariant = "classic", envId?: string) =>
    request<{ report: ValidationReport }>(`${envPrefix(envId)}/strategies/validate`, {
      method: "POST",
      body: JSON.stringify({ code, gameVariant })
    }),
  runSparring: (
    input: {
      gameVariant: GameVariant;
      code: string;
      opponentIds?: string[];
      seeds?: number[];
      swapSeats?: boolean;
      maxTicks?: number;
    },
    envId?: string
  ) =>
    request<{ report: SparringReport }>(`${envPrefix(envId)}/strategies/sparring`, {
      method: "POST",
      body: JSON.stringify(input)
    }),
  createStrategy: (
    input: {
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
    },
    envId?: string
  ) =>
    request<{
      strategy: StrategyRecord;
      duplicate: boolean;
      report: ValidationReport;
      receipt: SubmissionReceipt;
    }>(`${envPrefix(envId)}/strategies`, {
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
    },
    envId?: string
  ) =>
    request<{ strategy: StrategyRecord }>(`${envPrefix(envId)}/strategies/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch)
    }),
  deleteStrategy: (id: string, envId?: string) =>
    request<{ ok: boolean }>(`${envPrefix(envId)}/strategies/${encodeURIComponent(id)}`, { method: "DELETE" }),
  runMatch: (input: { strategyIds: string[]; seed?: number }, envId?: string) =>
    request<{ summary: MatchSummary; replay: MatchReplay }>(`${envPrefix(envId)}/matches`, {
      method: "POST",
      body: JSON.stringify(input)
    }),
  listMatches: (
    limit = 30,
    variant: GameVariant = "classic",
    signal?: AbortSignal,
    envId?: string,
    before?: { createdAt: string; id: string }
  ) =>
    request<{ matches: MatchSummary[] }>(
      `${envPrefix(envId)}/games/${encodeURIComponent(variant)}/matches?limit=${limit}${
        before ? `&before=${encodeURIComponent(before.createdAt)}&beforeId=${encodeURIComponent(before.id)}` : ""
      }`,
      { signal }
    ),
  getMatch: async (id: string, signal?: AbortSignal, envId?: string) => {
    const res = await request<{ summary: MatchSummary; replay: MatchReplay }>(
      `${envPrefix(envId)}/matches/${encodeURIComponent(id)}?compact=1`,
      { signal }
    );
    return { summary: res.summary, replay: hydrateMatchReplay(res.replay) };
  },
  runTournament: (
    input: {
      name?: string;
      strategyIds: string[];
      mode: "1v1" | "ffa";
      seedCount: number;
      baseSeed?: number;
      swapSeats: boolean;
    },
    envId?: string
  ) =>
    request<{ tournament: TournamentSummary; matches: MatchSummary[] }>(`${envPrefix(envId)}/tournaments`, {
      method: "POST",
      body: JSON.stringify(input)
    }),
  listTournaments: (variant: GameVariant = "classic", signal?: AbortSignal, envId?: string) =>
    request<{ tournaments: TournamentSummary[] }>(
      `${envPrefix(envId)}/games/${encodeURIComponent(variant)}/tournaments`,
      { signal }
    ),
  getTournament: (id: string, signal?: AbortSignal, envId?: string) =>
    request<{ tournament: TournamentSummary; matches: MatchSummary[] }>(
      `${envPrefix(envId)}/tournaments/${encodeURIComponent(id)}`,
      { signal }
    ),
  getTournamentSummary: (id: string, signal?: AbortSignal, envId?: string) =>
    request<{ tournament: TournamentSummary }>(
      `${envPrefix(envId)}/tournaments/${encodeURIComponent(id)}?matches=0`,
      { signal }
    ),
  getComputeStatus: (signal?: AbortSignal) =>
    request<ComputeStatusResponse>("/api/compute/status", { signal }),
  getLeaderboard: (
    variant: GameVariant = "classic",
    promptVersion?: string,
    round?: "all" | "initial" | "iterated",
    signal?: AbortSignal,
    envId?: string,
    games?: LeaderboardScope
  ) => {
    const q = new URLSearchParams();
    if (promptVersion) q.set("promptVersion", promptVersion);
    if (round && round !== "all") q.set("round", round);
    if (games) q.set("games", games);
    const qs = q.toString();
    return request<{
      envId: string;
      standings: RatingEntry[];
      matrix: Record<string, Record<string, HeadToHeadCell>>;
      totalMatches: number;
      scope: LeaderboardScope;
      scopes: LeaderboardScope[];
      minRankedGames: number;
      promptVersion: string | null;
      round: string;
      availablePromptVersions: string[];
    }>(`${envPrefix(envId)}/games/${encodeURIComponent(variant)}/leaderboard${qs ? `?${qs}` : ""}`, { signal });
  },

  // ---- Automated Evaluation Experiments ----
  getEvalRunnerStatus: (signal?: AbortSignal) =>
    request<EvalRunnerStatus>("/api/eval/runner/status", { signal }),
  getConsoleStatus: (consoleToken: string, signal?: AbortSignal) =>
    request<EvalConsoleStatus>(`/api/console/${encodeURIComponent(consoleToken)}/status`, { signal }),
  createConsoleExperiment: (consoleToken: string, input: EvalLaunchInput) =>
    request<{
      experiment: EvalExperimentRecord;
      urls: { evalDashboard: string; arena: string; leaderboard: string };
    }>(`/api/console/${encodeURIComponent(consoleToken)}/experiments`, {
      method: "POST",
      body: JSON.stringify(input)
    }),
  updateConsoleCpu: (consoleToken: string, envId: string, sandboxCpus: number, expectedRevision: number) =>
    request<{ ok: true; experiment: EvalExperimentRecord }>(
      `/api/console/${encodeURIComponent(consoleToken)}/env/${encodeURIComponent(envId)}/cpu`,
      { method: "POST", body: JSON.stringify({ sandboxCpus, expectedRevision }) }
    ),
  pauseConsoleExperiment: (consoleToken: string, envId: string) =>
    request<{ ok: true; experiment: EvalExperimentRecord }>(
      `/api/console/${encodeURIComponent(consoleToken)}/env/${encodeURIComponent(envId)}/pause`,
      { method: "POST" }
    ),
  cancelConsoleExperiment: (consoleToken: string, envId: string) =>
    request<{ ok: boolean; experiment: EvalExperimentRecord }>(
      `/api/console/${encodeURIComponent(consoleToken)}/env/${encodeURIComponent(envId)}/cancel`,
      { method: "POST" }
    ),
  resumeConsoleExperiment: (
    consoleToken: string,
    experiment: Pick<EvalExperimentRecord, "envId" | "maxTotalCostUsd">,
    change: number | { expectedUpdatedAt: string; concurrency?: number } | { additionalUsd: number; concurrency: number }
  ) =>
    request<{ ok: true; experiment: EvalExperimentRecord }>(
      `/api/console/${encodeURIComponent(consoleToken)}/env/${encodeURIComponent(experiment.envId)}/resume`,
      {
        method: "POST",
        body: JSON.stringify(typeof change === "number"
          ? { additionalUsd: change, expectedBudgetUsd: experiment.maxTotalCostUsd }
          : "additionalUsd" in change ? { ...change, expectedBudgetUsd: experiment.maxTotalCostUsd } : change)
      }
    ),
  listEvalSkills: (signal?: AbortSignal) => request<{ skills: EvalSkillInfo[] }>("/api/eval/skills", { signal }),
  createEvalExperiment: async (
    input: Omit<EvalLaunchInput, "executionTarget">,
    passcode?: string
  ) => {
    if ("executionTarget" in input && input.executionTarget !== "cloud") {
      throw new Error("Local experiments require the private Console.");
    }
    return request<{
      experiment: EvalExperimentRecord;
      urls: { evalDashboard: string; arena: string; leaderboard: string };
    }>("/api/eval/experiments", {
      method: "POST",
      headers: passcode ? { "X-Eval-Passcode": passcode } : undefined,
      body: JSON.stringify(input)
    });
  },
  getEvalExperimentByEnv: (envId: string, signal?: AbortSignal) =>
    request<{
      experiment: EvalExperimentRecord;
      runnerStatus: EvalExperimentRunnerStatus;
      canManage: boolean;
      tournaments: TournamentSummary[];
      strategies: StrategyRecord[];
    }>(`/api/env/${encodeURIComponent(envId)}/eval`, { signal }),
  startFinalEvaluation: (envId: string) =>
    request<{ ok: boolean; experiment: EvalExperimentRecord }>(
      `/api/env/${encodeURIComponent(envId)}/eval/final-evaluation`,
      { method: "POST" }
    ),
  cancelEvalExperiment: (envId: string, passcode?: string) =>
    request<{ ok: boolean; experiment: EvalExperimentRecord }>(
      `/api/env/${encodeURIComponent(envId)}/eval/cancel`,
      {
        method: "POST",
        headers: passcode ? { "X-Eval-Passcode": passcode } : undefined
      }
    )
};
