import React, { useEffect, useState } from "react";
import type {
  EvalCli,
  EvalCompetitorSpec,
  EvalExperimentRecord,
  GameVariant,
  StrategyRecord,
  TournamentSummary
} from "../../../src/shared/types";
import { ENV_ID_PUBLIC } from "../../../src/shared/variants";
import { api, type EvalRunnerStatus } from "../api";
import { envGamePath, navigateTo } from "../router";

interface Props {
  envId: string;
  variant: GameVariant;
  consoleToken?: string;
}

const CONSOLE_TOKEN_STORAGE_KEY = "tank_arena_console_token";
const RECENT_ENVS_KEY = "tank_arena_recent_eval_envs";

interface SavedEvalLink {
  envId: string;
  name: string;
  gameVariant: GameVariant;
  createdAt: string;
}

const CLI_OPTIONS: Array<{ id: EvalCli; label: string; hint: string }> = [
  { id: "pi", label: "pi", hint: "All models" },
  { id: "codex", label: "codex", hint: "Responses API" },
  { id: "copilot", label: "copilot", hint: "All models" },
  { id: "claude", label: "claude", hint: "All models" },
  { id: "antigravity", label: "antigravity (agy)", hint: "Gemini models" }
];

const DEFAULT_MODELS = [
  "gemini-4-neon",
  "gpt-6.3-astra",
  "gpt-6.2-sol",
  "gpt-6-luna",
  "grok-4.7"
];

const PRESET_MATRICES: Array<{ id: string; label: string; competitors: EvalCompetitorSpec[] }> = [
  {
    id: "top-5-harness",
    label: "5-Harness × Top Models (含 Antigravity)",
    competitors: [
      { key: "pi-gemini-4-neon", cli: "pi", model: "gemini-4-neon", reasoningEffort: "high" },
      { key: "pi-gpt-6.3-astra", cli: "pi", model: "gpt-6.3-astra", reasoningEffort: "high" },
      { key: "codex-gpt-6.3-astra", cli: "codex", model: "gpt-6.3-astra", reasoningEffort: "high" },
      { key: "copilot-gemini-4-neon", cli: "copilot", model: "gemini-4-neon", reasoningEffort: "high" },
      { key: "antigravity-gemini-4-neon", cli: "antigravity", model: "gemini-4-neon", reasoningEffort: "high" }
    ]
  },
  {
    id: "pi-models",
    label: "同 Harness (Pi) 比模型",
    competitors: [
      { key: "pi-gemini-4-neon", cli: "pi", model: "gemini-4-neon", reasoningEffort: "high" },
      { key: "pi-gpt-6.3-astra", cli: "pi", model: "gpt-6.3-astra", reasoningEffort: "high" },
      { key: "pi-gpt-6.2-sol", cli: "pi", model: "gpt-6.2-sol", reasoningEffort: "high" },
      { key: "pi-grok-4.7", cli: "pi", model: "grok-4.7", reasoningEffort: "high" }
    ]
  },
  {
    id: "neon-harnesses",
    label: "同模型 (Gemini-4-Neon) 比 5 大 Harness",
    competitors: [
      { key: "pi-gemini-4-neon", cli: "pi", model: "gemini-4-neon", reasoningEffort: "high" },
      { key: "codex-gemini-4-neon", cli: "codex", model: "gemini-4-neon", reasoningEffort: "high" },
      { key: "copilot-gemini-4-neon", cli: "copilot", model: "gemini-4-neon", reasoningEffort: "high" },
      { key: "claude-gemini-4-neon", cli: "claude", model: "gemini-4-neon", reasoningEffort: "high" },
      { key: "antigravity-gemini-4-neon", cli: "antigravity", model: "gemini-4-neon", reasoningEffort: "high" }
    ]
  }
];

function loadRecentLinks(): SavedEvalLink[] {
  try {
    const raw = localStorage.getItem(RECENT_ENVS_KEY);
    return raw ? (JSON.parse(raw) as SavedEvalLink[]) : [];
  } catch {
    return [];
  }
}

function saveRecentLink(item: SavedEvalLink): SavedEvalLink[] {
  const prev = loadRecentLinks().filter((x) => x.envId !== item.envId);
  const next = [item, ...prev].slice(0, 16);
  try {
    localStorage.setItem(RECENT_ENVS_KEY, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
  return next;
}

function getRememberedConsoleToken(): string {
  try {
    return localStorage.getItem(CONSOLE_TOKEN_STORAGE_KEY) || "";
  } catch {
    return "";
  }
}

function filterModelsForCli(cli: EvalCli, allModels: string[]): string[] {
  if (cli === "antigravity") {
    // Prefer canonical unprefixed Gemini model IDs (e.g. gemini-4-neon) for Antigravity CLI
    const gem = allModels.filter((m) => m.toLowerCase().includes("gemini") && !m.includes("/"));
    if (gem.length > 0) return gem;
    const anyGem = allModels.filter((m) => m.toLowerCase().includes("gemini"));
    return anyGem.length > 0 ? anyGem : ["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen"];
  }
  return allModels;
}

export const EvalTab: React.FC<Props> = ({ envId, variant, consoleToken }) => {
  const isPrivateEnv = envId !== ENV_ID_PUBLIC;
  const isConsoleMode = Boolean(consoleToken);

  const [runnerStatus, setRunnerStatus] = useState<EvalRunnerStatus | null>(null);
  const [serverExperiments, setServerExperiments] = useState<EvalExperimentRecord[]>([]);
  const [consoleDenied, setConsoleDenied] = useState(false);
  const [recentLinks, setRecentLinks] = useState<SavedEvalLink[]>(() => loadRecentLinks());

  // New Experiment Builder state (default to Tactical Fog 2v2 on Private Console)
  const [expName, setExpName] = useState("Tactical Fog — 5-Harness Top Models R1→R3");
  const [expVariant, setExpVariant] = useState<GameVariant>(
    isConsoleMode ? "tactical-fog" : variant
  );
  const [totalRounds, setTotalRounds] = useState(3);
  const [seedCount, setSeedCount] = useState(5);
  const [concurrency, setConcurrency] = useState(2);
  const [timeoutSec, setTimeoutSec] = useState(900);
  const [maxCostUsd, setMaxCostUsd] = useState(20);
  const [competitors, setCompetitors] = useState<EvalCompetitorSpec[]>(PRESET_MATRICES[0].competitors);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Active Private Experiment Progress state
  const [experiment, setExperiment] = useState<EvalExperimentRecord | null>(null);
  const [tournaments, setTournaments] = useState<TournamentSummary[]>([]);
  const [strategies, setStrategies] = useState<StrategyRecord[]>([]);
  const [loadingExp, setLoadingExp] = useState(false);
  const [expError, setExpError] = useState<string | null>(null);
  const [copiedUrl, setCopiedUrl] = useState(false);

  const rememberedConsoleToken = consoleToken || getRememberedConsoleToken();

  useEffect(() => {
    if (!isConsoleMode) {
      setExpVariant(variant);
    }
  }, [variant, isConsoleMode]);

  // Remember valid console token locally so user can cancel/return from /env/:envId/eval seamlessly
  useEffect(() => {
    if (!consoleToken) return;
    try {
      localStorage.setItem(CONSOLE_TOKEN_STORAGE_KEY, consoleToken);
    } catch {
      // ignore
    }
  }, [consoleToken]);

  // Poll runner status & server-side experiment list when inside Private Console (`/console/:token`)
  useEffect(() => {
    let active = true;
    const load = () => {
      if (consoleToken) {
        api
          .getConsoleStatus(consoleToken)
          .then((res) => {
            if (!active) return;
            setConsoleDenied(false);
            setRunnerStatus({ online: res.online, passcodeRequired: false, runner: res.runner });
            setServerExperiments(res.experiments || []);
          })
          .catch((err: unknown) => {
            if (!active) return;
            const status = (err as { status?: number })?.status;
            if (status === 401 || status === 403 || status === 404) {
              setConsoleDenied(true);
            } else {
              setFormError(
                `Temporary connection error while polling runner (${err instanceof Error ? err.message : String(err)}). Retrying...`
              );
            }
          });
      } else {
        api
          .getEvalRunnerStatus()
          .then((res) => {
            if (active) setRunnerStatus(res);
          })
          .catch(() => {});
      }
    };
    load();
    const timer = window.setInterval(load, 6000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [consoleToken]);

  // Poll active private experiment progress every 3s
  useEffect(() => {
    if (!isPrivateEnv) {
      setExperiment(null);
      setTournaments([]);
      setStrategies([]);
      return;
    }
    let active = true;
    setLoadingExp(true);
    setExpError(null);

    const fetchProgress = () => {
      api
        .getEvalExperimentByEnv(envId)
        .then((res) => {
          if (!active) return;
          setExperiment(res.experiment);
          setTournaments(res.tournaments);
          setStrategies(res.strategies);
          setLoadingExp(false);
          setExpError(null);
          setRecentLinks(
            saveRecentLink({
              envId: res.experiment.envId,
              name: res.experiment.name,
              gameVariant: res.experiment.gameVariant,
              createdAt: res.experiment.createdAt
            })
          );
        })
        .catch((err) => {
          if (!active) return;
          setLoadingExp(false);
          setExpError(err instanceof Error ? err.message : String(err));
        });
    };

    fetchProgress();
    const timer = window.setInterval(fetchProgress, 3000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [envId, isPrivateEnv]);

  const availableModels =
    runnerStatus?.runner?.models && runnerStatus.runner.models.length > 0
      ? runnerStatus.runner.models
      : DEFAULT_MODELS;

  const addCompetitor = () => {
    const model = availableModels[0] || "gemini-4-neon";
    setCompetitors((prev) => [
      ...prev,
      { key: `comp-${Date.now()}`, cli: "pi", model, reasoningEffort: "high" }
    ]);
  };

  const updateCompetitor = (idx: number, patch: Partial<EvalCompetitorSpec>) => {
    setCompetitors((prev) =>
      prev.map((c, i) => {
        if (i !== idx) return c;
        const next = { ...c, ...patch };
        // Auto-snap to Gemini model when switching CLI to antigravity
        if (patch.cli === "antigravity" && !next.model.toLowerCase().includes("gemini")) {
          const gemModels = filterModelsForCli("antigravity", availableModels);
          next.model = gemModels[0] || "gemini-4-neon";
        }
        return next;
      })
    );
  };

  const removeCompetitor = (idx: number) => {
    setCompetitors((prev) => prev.filter((_, i) => i !== idx));
  };

  const handleCreate = async () => {
    if (!consoleToken) return;
    setFormError(null);
    if (competitors.length < 2) {
      setFormError("Please add at least 2 Harness × Model competitors.");
      return;
    }
    setSubmitting(true);
    try {
      const res = await api.createConsoleExperiment(consoleToken, {
        name: expName.trim() || `${expVariant} Auto Eval`,
        gameVariant: expVariant,
        totalRounds,
        seedCount,
        swapSeats: true,
        concurrency,
        timeoutSec,
        maxTotalCostUsd: maxCostUsd,
        competitors
      });
      setRecentLinks(
        saveRecentLink({
          envId: res.experiment.envId,
          name: res.experiment.name,
          gameVariant: res.experiment.gameVariant,
          createdAt: res.experiment.createdAt
        })
      );
      navigateTo(`/env/${res.experiment.envId}/eval`);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleCancel = async () => {
    if (!experiment || !rememberedConsoleToken) return;
    try {
      const res = await api.cancelConsoleExperiment(rememberedConsoleToken, experiment.envId);
      setExperiment(res.experiment);
    } catch (err) {
      setExpError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCopyEnvLink = async () => {
    if (!experiment) return;
    try {
      await navigator.clipboard.writeText(`${window.location.origin}/env/${experiment.envId}/eval`);
      setCopiedUrl(true);
      window.setTimeout(() => setCopiedUrl(false), 1800);
    } catch {
      // ignore
    }
  };

  // ---- 1. Active Private Experiment Progress View (`/env/<64-hex>/eval`) ----
  if (isPrivateEnv) {
    if (loadingExp && !experiment) {
      return <div className="card">Loading isolated experiment {envId.slice(0, 12)}…</div>;
    }
    if (expError && !experiment) {
      return (
        <div className="card">
          <div className="alert alert-err">{expError}</div>
          <button
            className="btn"
            onClick={() =>
              navigateTo(
                rememberedConsoleToken
                  ? `/console/${rememberedConsoleToken}`
                  : envGamePath(ENV_ID_PUBLIC, variant, "arena")
              )
            }
          >
            {rememberedConsoleToken ? "Back to Private Eval Console" : "Back to Public Arena"}
          </button>
        </div>
      );
    }
    if (!experiment) return null;

    const statusBadge =
      experiment.status === "completed"
        ? "badge-green"
        : experiment.status === "failed" || experiment.status === "cancelled"
          ? "badge-red"
          : "badge-amber";

    const matchesPerRound =
      (experiment.competitors.length * (experiment.competitors.length - 1)) /
      2 *
      experiment.seedCount *
      (experiment.swapSeats ? 2 : 1);

    return (
      <div className="eval-shell">
        <div className="card eval-hero-card">
          <div className="card-title" style={{ marginBottom: 10 }}>
            <div className="row" style={{ gap: 8, minWidth: 0 }}>
              <span className="name-wrap" style={{ fontSize: 17 }}>{experiment.name}</span>
              <span className={`badge ${statusBadge} mono`}>{experiment.status.toUpperCase()}</span>
              <span className="badge badge-blue mono">
                Round {experiment.currentRound}/{experiment.totalRounds}
              </span>
            </div>
            <div className="eval-action-bar">
              {rememberedConsoleToken && (
                <button
                  className="btn btn-sm"
                  onClick={() => navigateTo(`/console/${rememberedConsoleToken}`)}
                >
                  ← Console
                </button>
              )}
              <button className="btn btn-sm" onClick={handleCopyEnvLink}>
                {copiedUrl ? "Link Copied!" : "Copy 64-Hex Link"}
              </button>
              <a
                className="btn btn-sm btn-secondary"
                href={envGamePath(experiment.envId, experiment.gameVariant, "leaderboard")}
                onClick={(e) => {
                  e.preventDefault();
                  navigateTo(envGamePath(experiment.envId, experiment.gameVariant, "leaderboard"));
                }}
              >
                Leaderboard
              </a>
              <a
                className="btn btn-sm btn-primary"
                href={envGamePath(experiment.envId, experiment.gameVariant, "arena")}
                onClick={(e) => {
                  e.preventDefault();
                  navigateTo(envGamePath(experiment.envId, experiment.gameVariant, "arena"));
                }}
              >
                Watch Replays
              </a>
              {rememberedConsoleToken &&
                (experiment.status === "queued" || experiment.status === "running") && (
                  <button className="btn btn-sm btn-danger" onClick={handleCancel}>
                    Cancel
                  </button>
                )}
            </div>
          </div>

          <div className="eval-kpi-grid">
            <div className="metric-box">
              <div className="metric-val">{experiment.gameVariant === "tactical-fog" ? "Tactical Fog" : "Classic"}</div>
              <div className="metric-lbl">Game Variant</div>
            </div>
            <div className="metric-box">
              <div className="metric-val">${experiment.totalCostUsd.toFixed(3)}</div>
              <div className="metric-lbl">Cost / ${experiment.maxTotalCostUsd} Cap</div>
            </div>
            <div className="metric-box">
              <div className="metric-val">{experiment.competitors.length}</div>
              <div className="metric-lbl">Competitors</div>
            </div>
            <div className="metric-box">
              <div className="metric-val">{matchesPerRound}</div>
              <div className="metric-lbl">1v1 Matches / Round</div>
            </div>
          </div>

          <div className="alert alert-info" style={{ marginTop: 12, marginBottom: 0 }}>
            <strong>Isolated Blind Environment</strong> ·{" "}
            <code className="mono">{experiment.envId.slice(0, 12)}…{experiment.envId.slice(-6)}</code> ·
            Competitor source code hidden by API; R2+ uses raw map + <code>actionTape</code> + black-box sparring.
          </div>

          {experiment.errorMessage && (
            <div className="alert alert-err" style={{ marginTop: 10, marginBottom: 0 }}>
              {experiment.errorMessage}
            </div>
          )}
          {!runnerStatus?.online && (experiment.status === "queued" || experiment.status === "running") && (
            <div className="alert alert-err" style={{ marginTop: 10, marginBottom: 0 }}>
              Host Eval Runner offline — waiting for <code>ailearn</code> runner heartbeat.
            </div>
          )}
        </div>

        {/* Per-Round Progress: Desktop table + Mobile card stack */}
        {experiment.rounds.map((r) => {
          const tour = r.tournamentId ? tournaments.find((t) => t.id === r.tournamentId) : null;
          return (
            <div key={r.round} className="card">
              <div className="card-title">
                <div className="row" style={{ gap: 8 }}>
                  <span>Round {r.round}</span>
                  <span
                    className={`badge ${
                      r.status === "completed"
                        ? "badge-green"
                        : r.status === "failed" || r.status === "cancelled"
                          ? "badge-red"
                          : r.status === "pending"
                            ? "badge-neutral"
                            : "badge-amber"
                    } mono`}
                  >
                    {r.status.toUpperCase()}
                  </span>
                </div>
                {tour && (
                  <a
                    className="btn btn-sm"
                    href={envGamePath(experiment.envId, experiment.gameVariant, `tournaments/${tour.id}`)}
                    onClick={(e) => {
                      e.preventDefault();
                      navigateTo(envGamePath(experiment.envId, experiment.gameVariant, `tournaments/${tour.id}`));
                    }}
                  >
                    Tournament: {tour.completedMatches}/{tour.totalMatches} →
                  </a>
                )}
              </div>

              {/* Desktop table */}
              <div className="table-wrap eval-desktop-only">
                <table>
                  <thead>
                    <tr>
                      <th>Competitor</th>
                      <th>Harness / Model</th>
                      <th>Effort</th>
                      <th>Status</th>
                      <th>Duration</th>
                      <th>Tokens / Cache</th>
                      <th>Cost (USD)</th>
                      <th>Result</th>
                    </tr>
                  </thead>
                  <tbody>
                    {r.tasks.map((t) => (
                      <tr key={`${r.round}-${t.competitorKey}`}>
                        <td className="name-wrap" style={{ minWidth: 165 }}>
                          <strong>{t.strategyName}</strong>
                          {t.strategyId && (
                            <div className="mono" style={{ fontSize: 11, color: "var(--ink-subtle)" }}>
                              {t.strategyId}
                            </div>
                          )}
                        </td>
                        <td className="mono" style={{ fontSize: 12 }}>
                          <span className="badge badge-blue">{t.cli}</span> {t.model}
                        </td>
                        <td className="mono" style={{ fontSize: 12 }}>
                          {t.effortsObserved.length > 0 ? t.effortsObserved.join(",") : t.reasoningEffort}
                        </td>
                        <td>
                          <span
                            className={`badge ${
                              t.status === "submitted"
                                ? "badge-green"
                                : t.status === "coding"
                                  ? "badge-amber"
                                  : t.status === "failed" || t.status === "cancelled"
                                    ? "badge-red"
                                    : "badge-neutral"
                            } mono`}
                          >
                            {t.status}
                          </span>
                        </td>
                        <td className="mono">{t.durationSec !== null ? `${t.durationSec}s` : "—"}</td>
                        <td className="mono" style={{ fontSize: 11.5 }}>
                          {t.inputTokens !== null
                            ? `${Math.round(t.inputTokens / 1000)}k in / ${Math.round((t.outputTokens || 0) / 1000)}k out${
                                t.cacheHitRate !== null ? ` (${Math.round(t.cacheHitRate * 100)}%)` : ""
                              }`
                            : "—"}
                        </td>
                        <td className="mono">{t.costUsd !== null ? `$${t.costUsd.toFixed(4)}` : "—"}</td>
                        <td style={{ fontSize: 12 }}>
                          {t.error ? (
                            <span style={{ color: "var(--red)" }}>{t.error}</span>
                          ) : t.summary ? (
                            <span style={{ color: "var(--green)" }}>{t.summary}</span>
                          ) : (
                            "—"
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {/* Mobile card stack */}
              <div className="eval-mobile-only">
                {r.tasks.map((t) => (
                  <div key={`m-${r.round}-${t.competitorKey}`} className="eval-mobile-task-card">
                    <div className="eval-mobile-task-head">
                      <strong className="name-wrap">{t.strategyName}</strong>
                      <span
                        className={`badge ${
                          t.status === "submitted"
                            ? "badge-green"
                            : t.status === "coding"
                              ? "badge-amber"
                              : t.status === "failed" || t.status === "cancelled"
                                ? "badge-red"
                                : "badge-neutral"
                        } mono`}
                      >
                        {t.status}
                      </span>
                    </div>
                    <div className="eval-mobile-task-meta mono">
                      <span className="badge badge-blue">{t.cli}</span>
                      <span>{t.model}</span>
                      <span>· effort: {t.effortsObserved.length > 0 ? t.effortsObserved.join(",") : t.reasoningEffort}</span>
                    </div>
                    <div className="eval-mobile-task-stats mono">
                      <span>⏱ {t.durationSec !== null ? `${t.durationSec}s` : "—"}</span>
                      <span>💰 {t.costUsd !== null ? `$${t.costUsd.toFixed(4)}` : "—"}</span>
                      <span>
                        📊{" "}
                        {t.inputTokens !== null
                          ? `${Math.round(t.inputTokens / 1000)}k/${Math.round((t.outputTokens || 0) / 1000)}k`
                          : "—"}
                      </span>
                    </div>
                    {(t.error || t.summary) && (
                      <div style={{ fontSize: 12, color: t.error ? "var(--red)" : "var(--green)" }}>
                        {t.error || t.summary}
                      </div>
                    )}
                  </div>
                ))}
              </div>

              {tour && tour.standings.length > 0 && (
                <div style={{ marginTop: 14 }}>
                  <div style={{ fontSize: 12.5, fontWeight: 700, color: "var(--ink-muted)", marginBottom: 6 }}>
                    Round {r.round} Tournament Standings ({tour.completedMatches}/{tour.totalMatches} · {tour.status})
                  </div>
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th>#</th>
                          <th>Strategy</th>
                          <th>BT Rating</th>
                          <th>Δ Parent</th>
                          <th>W-D-L</th>
                          <th>Score</th>
                          <th>Cost</th>
                        </tr>
                      </thead>
                      <tbody>
                        {tour.standings.map((s, idx) => {
                          const rec = strategies.find((x) => x.id === s.strategyId);
                          return (
                            <tr key={s.strategyId}>
                              <td className="mono">
                                <strong>#{idx + 1}</strong>
                              </td>
                              <td className="name-wrap" style={{ minWidth: 150 }}>
                                <strong>{s.name}</strong>{" "}
                                <span className="badge badge-neutral mono">R{s.iterationRound}</span>
                              </td>
                              <td className="mono">
                                <strong>{s.rating}</strong>
                              </td>
                              <td className="mono">
                                {s.ratingDelta === null ? (
                                  "—"
                                ) : (
                                  <span className={`badge ${s.ratingDelta >= 0 ? "badge-green" : "badge-red"}`}>
                                    {s.ratingDelta >= 0 ? `+${s.ratingDelta}` : s.ratingDelta}
                                  </span>
                                )}
                              </td>
                              <td className="mono">
                                {s.wins}-{s.draws}-{s.losses}
                              </td>
                              <td className="mono">{s.winRate}%</td>
                              <td className="mono">
                                {typeof rec?.telemetry?.costUsd === "number"
                                  ? `$${rec.telemetry.costUsd.toFixed(3)}`
                                  : "—"}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    );
  }

  // ---- 2. Public `/env/public/eval` without private console token -> Private Gate Notice ----
  if (!isConsoleMode || consoleDenied) {
    return (
      <div className="card" style={{ maxWidth: 680, margin: "0 auto" }}>
        <div className="card-title">
          <span>Private Auto Eval Console</span>
          <span className="badge badge-neutral">Capability URL Protected</span>
        </div>
        <p style={{ marginTop: 0, color: "var(--ink-muted)", fontSize: 13.5 }}>
          {consoleDenied
            ? "This private console token is invalid or revoked."
            : "The Automated Multi-Round Benchmark Console is hosted under a private 64-hex capability URL (/console/<64-hex>) so public visitors cannot trigger paid AI sandbox runs."}
        </p>
        <p style={{ fontSize: 13, color: "var(--ink-subtle)" }}>
          Open your bookmarked private console URL to configure and launch experiments without any password, or open a
          shared 64-hex experiment link (<code>/env/&lt;64-hex&gt;/eval</code>) to watch progress &amp; replays.
        </p>
        <button className="btn btn-primary" onClick={() => navigateTo(envGamePath(ENV_ID_PUBLIC, variant, "arena"))}>
          Return to Public Arena
        </button>
      </div>
    );
  }

  // ---- 3. Private 64-Hex Management Console (`/console/<64-hex>`) ----
  const activeClis = runnerStatus?.runner?.clis?.length
    ? runnerStatus.runner.clis
    : ["claude", "codex", "copilot", "pi", "antigravity"];
  const estMatchesPerRound = ((competitors.length * (competitors.length - 1)) / 2) * seedCount * 2;

  return (
    <div className="grid-main eval-console-grid">
      <div className="card">
        <div className="card-title">
          <div>
            <span>Auto Eval Private Console</span>
            <div style={{ fontSize: 12, fontWeight: 500, color: "var(--ink-muted)", marginTop: 2 }}>
              Zero-passcode 64-hex capability console · Bookmark this page for desktop &amp; mobile
            </div>
          </div>
          <span className={`badge ${runnerStatus?.online ? "badge-green" : "badge-red"} mono`}>
            {runnerStatus?.online
              ? `Runner Online · ${runnerStatus.runner?.hostname}${runnerStatus.runner?.busy ? " (BUSY)" : " (IDLE)"}`
              : "Host Eval Runner Offline"}
          </span>
        </div>

        <div className="eval-preset-bar">
          <span className="eval-preset-label">Quick Presets:</span>
          {PRESET_MATRICES.map((p) => (
            <button
              key={p.id}
              type="button"
              className="btn btn-sm"
              onClick={() => {
                setCompetitors(p.competitors.map((c) => ({ ...c })));
                setExpName(`${expVariant === "tactical-fog" ? "Tactical Fog" : "Classic"} — ${p.label}`);
              }}
            >
              {p.label}
            </button>
          ))}
        </div>

        {formError && <div className="alert alert-err">{formError}</div>}

        <div className="grid-2" style={{ gap: 10 }}>
          <div className="field">
            <label>Experiment Name</label>
            <input type="text" value={expName} onChange={(e) => setExpName(e.target.value)} />
          </div>
          <div className="field">
            <label>Game Variant</label>
            <select value={expVariant} onChange={(e) => setExpVariant(e.target.value as GameVariant)}>
              <option value="tactical-fog">Tactical Fog 2v2 (Fog, Armor, Bushes, Depots, Smoke)</option>
              <option value="classic">Classic Ricochet (1v1 Ricochet Maze)</option>
            </select>
          </div>
        </div>

        <div className="eval-params-grid">
          <div className="field" style={{ marginBottom: 0 }}>
            <label>Rounds (R1→RN)</label>
            <select value={totalRounds} onChange={(e) => setTotalRounds(Number(e.target.value))}>
              {[1, 2, 3, 4, 5].map((n) => (
                <option key={n} value={n}>
                  {n} {n === 1 ? "Round" : "Rounds"}
                </option>
              ))}
            </select>
          </div>
          <div className="field" style={{ marginBottom: 0 }}>
            <label>Seeds / Round</label>
            <select value={seedCount} onChange={(e) => setSeedCount(Number(e.target.value))}>
              {[2, 3, 5, 8].map((n) => (
                <option key={n} value={n}>
                  {n} Seeds ({((competitors.length * (competitors.length - 1)) / 2) * n * 2} games)
                </option>
              ))}
            </select>
          </div>
          <div className="field" style={{ marginBottom: 0 }}>
            <label>Parallel Sandboxes</label>
            <select value={concurrency} onChange={(e) => setConcurrency(Number(e.target.value))}>
              {[1, 2, 3, 4].map((n) => (
                <option key={n} value={n}>
                  {n} parallel
                </option>
              ))}
            </select>
          </div>
          <div className="field" style={{ marginBottom: 0 }}>
            <label>Timeout / Run (s)</label>
            <input
              type="number"
              min={180}
              max={2400}
              value={timeoutSec}
              onChange={(e) => setTimeoutSec(Number(e.target.value))}
            />
          </div>
          <div className="field" style={{ marginBottom: 0 }}>
            <label>Cost Cap (USD)</label>
            <input
              type="number"
              min={1}
              max={100}
              value={maxCostUsd}
              onChange={(e) => setMaxCostUsd(Number(e.target.value))}
            />
          </div>
        </div>

        <div className="field" style={{ marginTop: 14 }}>
          <div className="row" style={{ justifyContent: "space-between", marginBottom: 8 }}>
            <label style={{ margin: 0 }}>
              Harness × Model Competitor Matrix ({competitors.length} squads · {estMatchesPerRound} 1v1 games/round)
            </label>
            <button type="button" className="btn btn-sm btn-secondary" onClick={addCompetitor}>
              + Add Competitor
            </button>
          </div>

          <div className="eval-comp-list">
            {competitors.map((c, idx) => {
              const cliModels = filterModelsForCli(c.cli, availableModels);
              return (
                <div key={`${c.key}-${idx}`} className="eval-comp-card">
                  <div className="eval-comp-field">
                    <span className="eval-comp-sub">Harness CLI</span>
                    <select
                      value={c.cli}
                      onChange={(e) => updateCompetitor(idx, { cli: e.target.value as EvalCli })}
                    >
                      {CLI_OPTIONS.map((opt) => (
                        <option key={opt.id} value={opt.id}>
                          {opt.label}
                          {!activeClis.includes(opt.id) ? " (offline)" : ""}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="eval-comp-field eval-comp-model">
                    <span className="eval-comp-sub">
                      Model {c.cli === "antigravity" ? "(Gemini native bridge)" : ""}
                    </span>
                    <select
                      value={c.model}
                      onChange={(e) => updateCompetitor(idx, { model: e.target.value })}
                    >
                      {!cliModels.includes(c.model) && <option value={c.model}>{c.model}</option>}
                      {cliModels.map((m) => (
                        <option key={m} value={m}>
                          {m}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="eval-comp-field eval-comp-effort">
                    <span className="eval-comp-sub">Effort</span>
                    <select
                      value={c.reasoningEffort || "high"}
                      onChange={(e) => updateCompetitor(idx, { reasoningEffort: e.target.value })}
                    >
                      <option value="low">low</option>
                      <option value="medium">medium</option>
                      <option value="high">high</option>
                      <option value="xhigh">xhigh</option>
                      <option value="max">max</option>
                    </select>
                  </div>

                  <div className="eval-comp-remove">
                    <button
                      type="button"
                      className="btn btn-sm btn-danger"
                      disabled={competitors.length <= 2}
                      onClick={() => removeCompetitor(idx)}
                      aria-label="Remove competitor"
                    >
                      Remove
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        <button
          className="btn btn-primary eval-launch-btn"
          disabled={submitting || !runnerStatus?.online}
          onClick={handleCreate}
        >
          {submitting
            ? "Creating Isolated 64-Hex Environment..."
            : !runnerStatus?.online
              ? "Waiting for Host Eval Runner..."
              : `Launch ${totalRounds}-Round Experiment (${competitors.length} Competitors)`}
        </button>
      </div>

      <div className="card">
        <div className="card-title">
          <span>All Private Experiments</span>
          <span className="badge badge-neutral">{serverExperiments.length || recentLinks.length}</span>
        </div>
        <p style={{ marginTop: 0, fontSize: 12.5, color: "var(--ink-muted)" }}>
          Synced across desktop &amp; phone via this private 64-hex console URL. Public visitors cannot see this list.
        </p>

        {serverExperiments.length === 0 ? (
          <p style={{ fontSize: 13, color: "var(--ink-subtle)" }}>
            No automated experiments launched yet. Pick a preset on the left and tap Launch.
          </p>
        ) : (
          <div className="event-feed" style={{ maxHeight: 540 }}>
            {serverExperiments.map((exp) => {
              const badge =
                exp.status === "completed"
                  ? "badge-green"
                  : exp.status === "failed" || exp.status === "cancelled"
                    ? "badge-red"
                    : "badge-amber";
              return (
                <div
                  key={exp.id}
                  className="event-row eval-exp-item"
                  onClick={() => navigateTo(`/env/${exp.envId}/eval`)}
                >
                  <div className="matchup-stack" style={{ flex: 1 }}>
                    <div className="row" style={{ gap: 6, justifyContent: "space-between" }}>
                      <strong className="name-wrap">{exp.name}</strong>
                      <span className={`badge ${badge} mono`}>{exp.status}</span>
                    </div>
                    <div className="mono" style={{ fontSize: 11.5, color: "var(--ink-subtle)" }}>
                      {exp.gameVariant} · R{exp.currentRound}/{exp.totalRounds} · {exp.competitors.length} bots · $
                      {exp.totalCostUsd.toFixed(3)}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
