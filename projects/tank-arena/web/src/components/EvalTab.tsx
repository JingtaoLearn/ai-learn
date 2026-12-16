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
}

const PASSCODE_STORAGE_KEY = "tank_arena_eval_passcode";
const RECENT_ENVS_KEY = "tank_arena_recent_eval_envs";

interface SavedEvalLink {
  envId: string;
  name: string;
  gameVariant: GameVariant;
  createdAt: string;
}

const DEFAULT_MODELS = [
  "gemini-4-neon",
  "gpt-6.3-astra",
  "gpt-6.2-sol",
  "gpt-6-luna",
  "grok-4.7"
];

const DEFAULT_COMPETITORS: EvalCompetitorSpec[] = [
  { key: "pi-gemini-4-neon", cli: "pi", model: "gemini-4-neon", reasoningEffort: "high" },
  { key: "pi-gpt-6.3-astra", cli: "pi", model: "gpt-6.3-astra", reasoningEffort: "high" },
  { key: "codex-gpt-6.3-astra", cli: "codex", model: "gpt-6.3-astra", reasoningEffort: "high" },
  { key: "copilot-gemini-4-neon", cli: "copilot", model: "gemini-4-neon", reasoningEffort: "high" }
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
  const next = [item, ...prev].slice(0, 12);
  try {
    localStorage.setItem(RECENT_ENVS_KEY, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
  return next;
}

export const EvalTab: React.FC<Props> = ({ envId, variant }) => {
  const isPrivateEnv = envId !== ENV_ID_PUBLIC;

  const [runnerStatus, setRunnerStatus] = useState<EvalRunnerStatus | null>(null);
  const [passcode, setPasscode] = useState<string>(() => {
    try {
      return localStorage.getItem(PASSCODE_STORAGE_KEY) || "";
    } catch {
      return "";
    }
  });
  const [recentLinks, setRecentLinks] = useState<SavedEvalLink[]>(() => loadRecentLinks());

  // New Experiment Builder state
  const [expName, setExpName] = useState("Tactical Fog — Top Models R1→R3");
  const [expVariant, setExpVariant] = useState<GameVariant>(variant);
  const [totalRounds, setTotalRounds] = useState(3);
  const [seedCount, setSeedCount] = useState(5);
  const [concurrency, setConcurrency] = useState(2);
  const [timeoutSec, setTimeoutSec] = useState(900);
  const [maxCostUsd, setMaxCostUsd] = useState(20);
  const [competitors, setCompetitors] = useState<EvalCompetitorSpec[]>(DEFAULT_COMPETITORS);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Active Private Experiment Progress state
  const [experiment, setExperiment] = useState<EvalExperimentRecord | null>(null);
  const [tournaments, setTournaments] = useState<TournamentSummary[]>([]);
  const [strategies, setStrategies] = useState<StrategyRecord[]>([]);
  const [loadingExp, setLoadingExp] = useState(false);
  const [expError, setExpError] = useState<string | null>(null);
  const [copiedUrl, setCopiedUrl] = useState(false);

  useEffect(() => {
    setExpVariant(variant);
  }, [variant]);

  // Poll host eval runner status
  useEffect(() => {
    let active = true;
    const load = () => {
      api
        .getEvalRunnerStatus()
        .then((res) => {
          if (active) setRunnerStatus(res);
        })
        .catch(() => {});
    };
    load();
    const timer = window.setInterval(load, 8000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);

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

  const handleSavePasscode = (val: string) => {
    setPasscode(val);
    try {
      localStorage.setItem(PASSCODE_STORAGE_KEY, val);
    } catch {
      // ignore
    }
  };

  const addCompetitor = () => {
    const model = availableModels[0] || "gemini-4-neon";
    setCompetitors((prev) => [
      ...prev,
      { key: `comp-${Date.now()}`, cli: "pi", model, reasoningEffort: "high" }
    ]);
  };

  const updateCompetitor = (idx: number, patch: Partial<EvalCompetitorSpec>) => {
    setCompetitors((prev) => prev.map((c, i) => (i === idx ? { ...c, ...patch } : c)));
  };

  const removeCompetitor = (idx: number) => {
    setCompetitors((prev) => prev.filter((_, i) => i !== idx));
  };

  const handleCreate = async () => {
    setFormError(null);
    if (competitors.length < 2) {
      setFormError("Please add at least 2 Harness × Model competitors.");
      return;
    }
    setSubmitting(true);
    try {
      const res = await api.createEvalExperiment(
        {
          name: expName.trim() || `${expVariant} Auto Eval`,
          gameVariant: expVariant,
          totalRounds,
          seedCount,
          swapSeats: true,
          concurrency,
          timeoutSec,
          maxTotalCostUsd: maxCostUsd,
          competitors
        },
        passcode.trim() || undefined
      );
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
    if (!experiment) return;
    try {
      const res = await api.cancelEvalExperiment(experiment.envId, passcode.trim() || undefined);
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

  // ---- Render Active Private Experiment Dashboard (`/env/<64-hex>/eval`) ----
  if (isPrivateEnv) {
    if (loadingExp && !experiment) {
      return <div className="card">Loading isolated experiment {envId.slice(0, 12)}…</div>;
    }
    if (expError && !experiment) {
      return (
        <div className="card">
          <div className="alert alert-err">{expError}</div>
          <button className="btn" onClick={() => navigateTo(`/env/${ENV_ID_PUBLIC}/eval`)}>
            Back to Auto Eval Launcher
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

    return (
      <div>
        <div className="card">
          <div className="card-title">
            <div className="row" style={{ gap: 8 }}>
              <span>{experiment.name}</span>
              <span className={`badge ${statusBadge} mono`}>{experiment.status.toUpperCase()}</span>
              <span className="badge badge-blue mono">
                Round {experiment.currentRound}/{experiment.totalRounds}
              </span>
              <span className="badge badge-neutral mono">
                Total Cost: ${experiment.totalCostUsd.toFixed(3)} / ${experiment.maxTotalCostUsd}
              </span>
            </div>
            <div className="row" style={{ gap: 6 }}>
              <button className="btn btn-sm" onClick={handleCopyEnvLink}>
                {copiedUrl ? "64-Hex Link Copied!" : "Copy Private 64-Hex Link"}
              </button>
              <a
                className="btn btn-sm btn-secondary"
                href={envGamePath(experiment.envId, experiment.gameVariant, "leaderboard")}
                onClick={(e) => {
                  e.preventDefault();
                  navigateTo(envGamePath(experiment.envId, experiment.gameVariant, "leaderboard"));
                }}
              >
                Env Leaderboard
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
              {(experiment.status === "queued" || experiment.status === "running") && (
                <button className="btn btn-sm btn-danger" onClick={handleCancel}>
                  Cancel
                </button>
              )}
            </div>
          </div>

          <div className="alert alert-info" style={{ marginBottom: 10 }}>
            <strong>Isolated Blind Environment</strong> · <code className="mono">{experiment.envId.slice(0, 16)}…{experiment.envId.slice(-8)}</code> ·
            Variant: <strong>{experiment.gameVariant}</strong> · 1v1 Round-Robin ({experiment.seedCount} seeds × swap seats) ·
            Competitor source code is hidden by API; R2+ iterations use raw map + per-tick <code>actionTape</code> + black-box sparring.
          </div>

          {experiment.errorMessage && <div className="alert alert-err">{experiment.errorMessage}</div>}
          {!runnerStatus?.online && (experiment.status === "queued" || experiment.status === "running") && (
            <div className="alert alert-err">
              Host Eval Runner is currently offline — waiting for <code>ailearn</code> runner heartbeat to pick up this job.
            </div>
          )}
        </div>

        {/* Per-Round Progress & Tournament Standings */}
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
                    Tournament: {tour.completedMatches}/{tour.totalMatches} matches →
                  </a>
                )}
              </div>

              <div className="table-wrap">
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
                        <td>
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
                                t.cacheHitRate !== null ? ` (${Math.round(t.cacheHitRate * 100)}% cache)` : ""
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

              {tour && tour.standings.length > 0 && (
                <div style={{ marginTop: 12 }}>
                  <div style={{ fontSize: 12.5, fontWeight: 700, color: "var(--ink-muted)", marginBottom: 6 }}>
                    Round {r.round} Tournament Standings ({tour.completedMatches}/{tour.totalMatches} matches · {tour.status})
                  </div>
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th>#</th>
                          <th>Strategy</th>
                          <th>BT Rating</th>
                          <th>Δ vs Parent</th>
                          <th>W-D-L</th>
                          <th>Score %</th>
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
                              <td>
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

  // ---- Render Experiment Launcher (`/env/public/eval`) ----
  return (
    <div className="grid-main">
      <div className="card">
        <div className="card-title">
          <span>Launch Automated Multi-Round AI Benchmark (ai-sandbox × Tank Arena)</span>
          <span className={`badge ${runnerStatus?.online ? "badge-green" : "badge-red"} mono`}>
            {runnerStatus?.online
              ? `Runner Online (${runnerStatus.runner?.hostname}${runnerStatus.runner?.busy ? " · BUSY" : " · IDLE"})`
              : "Host Eval Runner Offline"}
          </span>
        </div>

        <p style={{ marginTop: 0, fontSize: 13, color: "var(--ink-muted)" }}>
          Creates a fresh <strong>64-hex isolated blind environment</strong> (<code>/env/&lt;64-hex&gt;/...</code>), runs each
          selected <strong>Harness × Model</strong> inside an isolated Docker sandbox from Round 1 cold-start through
          Round {totalRounds} black-box iteration, executes symmetric 1v1 swap-seat tournaments, and tracks BT Rating vs
          Token/USD Cost.
        </p>

        {formError && <div className="alert alert-err">{formError}</div>}

        <div className="grid-2" style={{ gap: 10 }}>
          <div className="field">
            <label>Experiment Name</label>
            <input type="text" value={expName} onChange={(e) => setExpName(e.target.value)} />
          </div>
          <div className="field">
            <label>Game Variant</label>
            <select value={expVariant} onChange={(e) => setExpVariant(e.target.value as GameVariant)}>
              <option value="tactical-fog">Tactical Fog 2v2 (Fog of War, Armor, Bushes, Depots, Smoke)</option>
              <option value="classic">Classic Ricochet (1v1 Ricochet Maze)</option>
            </select>
          </div>
        </div>

        <div className="row" style={{ gap: 10, marginBottom: 12 }}>
          <div className="field" style={{ width: 130, marginBottom: 0 }}>
            <label>Rounds (R1→RN)</label>
            <select value={totalRounds} onChange={(e) => setTotalRounds(Number(e.target.value))}>
              {[1, 2, 3, 4, 5].map((n) => (
                <option key={n} value={n}>
                  {n} {n === 1 ? "Round" : "Rounds"}
                </option>
              ))}
            </select>
          </div>
          <div className="field" style={{ width: 145, marginBottom: 0 }}>
            <label>Seeds / Round (1v1×2)</label>
            <select value={seedCount} onChange={(e) => setSeedCount(Number(e.target.value))}>
              {[2, 3, 5, 8].map((n) => (
                <option key={n} value={n}>
                  {n} Seeds
                </option>
              ))}
            </select>
          </div>
          <div className="field" style={{ width: 130, marginBottom: 0 }}>
            <label>Parallel Sandboxes</label>
            <select value={concurrency} onChange={(e) => setConcurrency(Number(e.target.value))}>
              {[1, 2, 3, 4].map((n) => (
                <option key={n} value={n}>
                  {n} parallel
                </option>
              ))}
            </select>
          </div>
          <div className="field" style={{ width: 135, marginBottom: 0 }}>
            <label>Timeout / Run (s)</label>
            <input
              type="number"
              min={180}
              max={2400}
              value={timeoutSec}
              onChange={(e) => setTimeoutSec(Number(e.target.value))}
            />
          </div>
          <div className="field" style={{ width: 135, marginBottom: 0 }}>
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

        <div className="field">
          <div className="row" style={{ justifyContent: "space-between", marginBottom: 6 }}>
            <label style={{ margin: 0 }}>Harness × Model Competitor Matrix ({competitors.length})</label>
            <button type="button" className="btn btn-sm" onClick={addCompetitor}>
              + Add Competitor
            </button>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {competitors.map((c, idx) => (
              <div key={c.key + idx} className="row" style={{ gap: 8 }}>
                <select
                  style={{ width: 130 }}
                  value={c.cli}
                  onChange={(e) => updateCompetitor(idx, { cli: e.target.value as EvalCli })}
                >
                  <option value="pi">pi</option>
                  <option value="codex">codex</option>
                  <option value="copilot">copilot</option>
                  <option value="claude">claude</option>
                </select>
                <select
                  style={{ flex: 1, minWidth: 200 }}
                  value={c.model}
                  onChange={(e) => updateCompetitor(idx, { model: e.target.value })}
                >
                  {!availableModels.includes(c.model) && <option value={c.model}>{c.model}</option>}
                  {availableModels.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
                <select
                  style={{ width: 120 }}
                  value={c.reasoningEffort || "high"}
                  onChange={(e) => updateCompetitor(idx, { reasoningEffort: e.target.value })}
                >
                  <option value="low">low</option>
                  <option value="medium">medium</option>
                  <option value="high">high</option>
                  <option value="xhigh">xhigh</option>
                  <option value="max">max</option>
                </select>
                <button
                  type="button"
                  className="btn btn-sm btn-danger"
                  disabled={competitors.length <= 2}
                  onClick={() => removeCompetitor(idx)}
                >
                  Remove
                </button>
              </div>
            ))}
          </div>
        </div>

        {runnerStatus?.passcodeRequired && (
          <div className="field" style={{ maxWidth: 340 }}>
            <label>Eval Trigger Passcode (saved locally in browser)</label>
            <input
              type="password"
              placeholder="Enter trigger passcode"
              value={passcode}
              onChange={(e) => handleSavePasscode(e.target.value)}
            />
          </div>
        )}

        <button className="btn btn-primary" disabled={submitting} onClick={handleCreate}>
          {submitting ? "Creating Isolated 64-Hex Environment..." : "Launch Automated Multi-Round Experiment"}
        </button>
      </div>

      <div className="card">
        <div className="card-title">
          <span>Your Recent Private Environments (Browser Local)</span>
          <span className="badge badge-neutral">{recentLinks.length}</span>
        </div>
        <p style={{ marginTop: 0, fontSize: 12.5, color: "var(--ink-muted)" }}>
          Private 64-hex environments are never enumerated publicly by the server. Only links opened or created in this
          browser are bookmarked here.
        </p>
        {recentLinks.length === 0 ? (
          <p style={{ fontSize: 13, color: "var(--ink-subtle)" }}>
            No private experiments launched from this browser yet.
          </p>
        ) : (
          <div className="event-feed" style={{ maxHeight: 360 }}>
            {recentLinks.map((item) => (
              <div
                key={item.envId}
                className="event-row row"
                style={{ justifyContent: "space-between", cursor: "pointer" }}
                onClick={() => navigateTo(`/env/${item.envId}/eval`)}
              >
                <div>
                  <strong>{item.name}</strong>
                  <div className="mono" style={{ fontSize: 11, color: "var(--ink-subtle)" }}>
                    {item.gameVariant} · {item.envId.slice(0, 12)}…
                  </div>
                </div>
                <span className="btn btn-sm">Open →</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
