import React, { useEffect, useState } from "react";
import type {
  ComputeStatusResponse,
  GameVariant,
  MatchSummary,
  StrategyRecord,
  TournamentSummary
} from "../../../src/shared/types";
import { MAX_PUBLIC_TOURNAMENT_STRATEGIES, tournamentGames } from "../../../src/shared/evaluation";
import { api } from "../api";
import { buildClientIteratePrompt } from "../iteratePrompt";
import { gamePath, navigateTo, replaceTo } from "../router";
import { shortStrategyName, stripVersionSuffix } from "../format";
import {
  applyMatchFilters,
  EMPTY_MATCH_FILTER,
  hasActiveMatchFilters,
  parseFilterFromSearch,
  syncFilterToUrl,
  type MatchFilterState
} from "../matchFilters";
import { H2HModal } from "./H2HModal";
import { LiveRefreshBadge } from "./LiveRefreshBadge";
import { MatchFilterBar, MatchTraitBadges } from "./MatchFilterBar";
import { ReplayModal } from "./ReplayModal";
import {
  COMPACT_MATRIX_ENTRIES, FEEDBACK_HINT, isCarried, meanScore, ParentDelta, rankLabels, RatingValue, RoundBadge,
  SupersededBadge, SupersededToggle
} from "./StandingBadges";

interface Props {
  isCurrent: () => boolean;
  variant: GameVariant;
  strategies: StrategyRecord[];
  tournaments: TournamentSummary[];
  computeStatus: ComputeStatusResponse | null;
  /** From the spec: public and unauthorized requests stay at the public cap until it loads. */
  maxStrategies?: number;
  initialTournamentId?: string;
  onTournamentCreated: () => void;
}

// A 48-entry cup has thousands of games: poll its summary only and reload replays when it ends.
const LIVE_REPLAY_LIMIT = 500;
const REPLAY_ROWS = 200;
// The pre-checked cup keeps its pre-48 size; larger fields take an explicit choice.
const DEFAULT_PICKS = 10;

export const TournamentTab: React.FC<Props> = ({
  isCurrent,
  variant,
  strategies,
  tournaments,
  computeStatus,
  maxStrategies = MAX_PUBLIC_TOURNAMENT_STRATEGIES,
  initialTournamentId,
  onTournamentCreated
}) => {
  const [name, setName] = useState("");
  const [selection, setSelectedIds] = useState<string[] | null>(null);
  const [mode, setMode] = useState<"1v1" | "ffa">("1v1");
  const [seedCount, setSeedCount] = useState(3);
  const [baseSeed, setBaseSeed] = useState("");
  const [swapSeats, setSwapSeats] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [copiedIterId, setCopiedIterId] = useState<string | null>(null);
  const [copiedIterNotice, setCopiedIterNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadedTour, setActiveTour] = useState<TournamentSummary | null>(null);
  const [detailError, setDetailError] = useState<{ id: string; message: string } | null>(null);
  const [detailRetry, setDetailRetry] = useState(0);
  const [activeMatches, setActiveMatches] = useState<MatchSummary[]>([]);
  const [showBaselines, setShowBuiltins] = useState<boolean | null>(null);
  const [showSuperseded, setShowSuperseded] = useState(false);
  const [matchFilter, setMatchFilter] = useState<MatchFilterState>(() =>
    typeof window !== "undefined" ? parseFilterFromSearch(window.location.search) : EMPTY_MATCH_FILTER
  );
  const [pollError, setPollError] = useState(false);
  const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(null);
  const [h2hPair, setH2hPair] = useState<{ rowId: string; colId: string } | null>(null);
  const [modalReplay, setModalReplay] = useState<{
    matchId: string;
    matches: MatchSummary[];
    fromH2H?: boolean;
  } | null>(null);
  const [replayRows, setReplayRows] = useState(REPLAY_ROWS);

  const updateMatchFilter = (next: MatchFilterState) => {
    setMatchFilter(next);
    syncFilterToUrl(next);
  };

  useEffect(() => {
    setH2hPair(null);
    setModalReplay(null);
    setReplayRows(REPLAY_ROWS);
  }, [initialTournamentId, variant]);

  const customStrategies = strategies.filter((s) => !s.isBuiltin);
  const builtinStrategies = strategies.filter((s) => s.isBuiltin);
  const current = customStrategies.filter((s) => !s.supersededBy);
  const superseded = customStrategies.length - current.length;
  const pickable = showSuperseded ? customStrategies : current;
  const showBuiltins = showBaselines ?? current.length < 2;
  const limit = mode === "ffa" ? 4 : maxStrategies;
  const baseline = builtinStrategies.find((s) => s.name === "RicochetSniper") || builtinStrategies[0];
  // Showing superseded entries never selects them.
  const defaults = current.length === 0
    ? builtinStrategies.slice(0, 4)
    : current.length === 1 && baseline
      ? [current[0], baseline]
      : current.slice(0, Math.min(limit, DEFAULT_PICKS));
  // null follows the current roster; an explicit Clear must stay empty on refresh. Hidden entries drop out.
  const validIds = new Set([...pickable, ...builtinStrategies].map((s) => s.id));
  const versionOf = (id: string) => strategies.find((s) => s.id === id)?.version;
  const selectedIds = [...new Set(selection ?? defaults.map((s) => s.id))].filter((id) => validIds.has(id));
  const validSelection = selectedIds.length >= 2 && selectedIds.length <= limit;
  const targetId = initialTournamentId || tournaments[0]?.id;
  const activeTour = loadedTour?.id === targetId ? loadedTour : null;
  const standingLabels = rankLabels(activeTour?.standings ?? []);

  // Initial load or route change for /tournaments/:id
  useEffect(() => {
    if (!targetId || activeTour || !isCurrent()) return;
    const ac = new AbortController();
    setDetailError(null);
    api
      .getTournament(targetId, ac.signal)
      .then((res) => {
        if (ac.signal.aborted || !isCurrent()) return;
        if (initialTournamentId) {
          const canonical = gamePath(res.tournament.gameVariant, `tournaments/${res.tournament.id}`);
          if (window.location.pathname !== canonical) replaceTo(canonical);
        }
        if (res.tournament.gameVariant !== variant) return;
        setActiveTour(res.tournament);
        setActiveMatches(res.matches);
      })
      .catch((err: unknown) => {
        if (ac.signal.aborted || !isCurrent()) return;
        const missing = err instanceof Error && "status" in err && err.status === 404;
        const local = !missing && tournaments.find((t) => t.id === targetId);
        if (local) {
          setActiveTour(local);
          setActiveMatches([]);
        } else {
          setDetailError({
            id: targetId,
            message: missing ? "Tournament not found." : "Could not load tournament details."
          });
        }
      });
    return () => ac.abort();
  }, [targetId, initialTournamentId, tournaments, activeTour, variant, isCurrent, detailRetry]);

  // Live polling while active tournament is queued or running
  useEffect(() => {
    if (!activeTour) return;
    if (activeTour.status !== "queued" && activeTour.status !== "running") return;

    const id = activeTour.id;
    const live = activeTour.totalMatches <= LIVE_REPLAY_LIMIT;
    let cancelled = false;
    let pending = false;
    const timer = window.setInterval(() => {
      if (pending || !isCurrent()) return;
      pending = true;
      const poll: Promise<{ tournament: TournamentSummary; matches?: MatchSummary[] }> =
        live ? api.getTournament(id) : api.getTournamentSummary(id);
      poll
        .then(async (res) => {
          if (cancelled || !isCurrent()) return;
          const done = res.tournament.status === "completed" || res.tournament.status === "failed";
          const matches = res.matches ?? (done ? (await api.getTournament(id)).matches : null);
          if (cancelled || !isCurrent()) return;
          setPollError(false);
          setLastSyncedAt(Date.now());
          setActiveTour(res.tournament);
          if (matches) setActiveMatches(matches);
          if (done) onTournamentCreated();
        })
        .catch(() => {
          if (!cancelled && isCurrent()) setPollError(true);
        })
        .finally(() => { pending = false; });
    }, 1500);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [activeTour?.id, activeTour?.status, onTournamentCreated, isCurrent]);

  const toggleId = (id: string) => {
    setSelectedIds(selectedIds.includes(id) ? selectedIds.filter((x) => x !== id) : [...selectedIds, id]);
  };

  const estimatedGames = tournamentGames(selectedIds.length, seedCount, swapSeats, mode);

  const remoteByCount = validSelection && computeStatus?.remoteOnline && estimatedGames > computeStatus.heavyThreshold;

  const handleRun = async () => {
    setError(null);
    if (!validSelection || !isCurrent()) return;
    setSubmitting(true);
    try {
      const res = await api.runTournament({
        name: name.trim() || undefined,
        strategyIds: selectedIds,
        mode,
        seedCount,
        baseSeed: baseSeed.trim() ? Number(baseSeed.trim()) : undefined,
        swapSeats
      });
      if (!isCurrent()) return;
      setActiveTour(res.tournament);
      setActiveMatches(res.matches || []);
      onTournamentCreated();
      navigateTo(gamePath(res.tournament.gameVariant, `tournaments/${res.tournament.id}`));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleCopyTourLink = async () => {
    if (!activeTour) return;
    try {
      await navigator.clipboard.writeText(
        `${window.location.origin}${gamePath(activeTour.gameVariant, `tournaments/${activeTour.id}`)}`
      );
      setCopiedLink(true);
      window.setTimeout(() => setCopiedLink(false), 1800);
    } catch {
      // ignore
    }
  };

  const handleCopyIterateForRow = async (r: TournamentSummary["standings"][number]) => {
    if (!activeTour || !isCurrent()) return;
    const strat = customStrategies.find((s) => s.id === r.strategyId);
    if (!strat) return;
    const text = buildClientIteratePrompt(strat, { tournament: activeTour, games: r.games });
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedIterId(r.strategyId);
      setCopiedIterNotice(
        `Copied R2+ prompt — Base: "${r.name}" R${r.iterationRound} (${r.version}, ${r.model}) · Scope: Tournament "${activeTour.name}" (${activeTour.id}, ${r.games} games)`
      );
      window.setTimeout(() => setCopiedIterId(null), 2000);
    } catch {
      // ignore
    }
  };

  const distinctCustomPrompts = activeTour
    ? Array.from(
        new Set(
          activeTour.standings
            .filter((s) => !s.isBuiltin && s.promptVersion)
            .map((s) => s.promptVersion)
        )
      )
    : [];

  const progressPct =
    activeTour && activeTour.totalMatches > 0
      ? Math.min(100, Math.round((activeTour.completedMatches / activeTour.totalMatches) * 100))
      : 0;

  const onlineWorkers = computeStatus?.workers.filter((w) => w.online && !w.ineligibleReason) ?? [];
  const workerMatches = Object.entries(activeTour?.workerMatches ?? {}).sort((a, b) => b[1] - a[1]);

  return (
    <div>
      <div className="card">
        <div className="card-title">
          <span>Launch Async Round-Robin / Multi-Tank Tournament</span>
          <div className="row" style={{ gap: 6 }}>
            {computeStatus?.remoteOnline ? (
              <span className="badge badge-green">
                Remote: {onlineWorkers.map((w) => `${w.workerId} (${w.cores}c · load ${w.loadAvg1m ?? 0})`).join(", ")}
              </span>
            ) : (
              <span className="badge badge-neutral">{computeStatus ? "No remote worker online" : "Checking workers…"}</span>
            )}
            <span className="badge badge-blue mono">
              Est. {validSelection ? estimatedGames : 0} matches · {remoteByCount ? "remote eligible" : "server decides"}
            </span>
          </div>
        </div>

        <p style={{ marginTop: 0, fontSize: 12.5, color: "var(--ink-muted)" }}>
          Tournaments run asynchronously with live progress.{" "}
          {computeStatus && (
            <>When online, remote workers share cups with more than {computeStatus.heavyThreshold} matches or{" "}
              {computeStatus.heavyCpuSecThreshold != null
                ? `at least ${computeStatus.heavyCpuSecThreshold} CPU seconds`
                : "a CPU estimate at or above the server threshold"}, each leasing chunks of matches for its free slots.
              The server estimates CPU time at queueing; other cups, and remote cups no worker can take, run locally.</>
          )}
        </p>

        {error && <div className="alert alert-err">{error}</div>}

        <div className="field">
          <div className="row" style={{ justifyContent: "space-between", marginBottom: 6 }}>
            <label style={{ margin: 0 }}>
              Submitted AI Strategies ({selectedIds.length} selected) · Choose 2–{limit}
            </label>
            <div className="row" style={{ gap: 6 }}>
              {pickable.length > 0 && (
                <>
                  <button
                    className="btn btn-sm"
                    type="button"
                    onClick={() => setSelectedIds(pickable.slice(0, limit).map((s) => s.id))}
                  >
                    Select All Custom ({Math.min(limit, pickable.length)})
                  </button>
                  <button
                    className="btn btn-sm"
                    type="button"
                    onClick={() => {
                      const latestByName = new Map<string, StrategyRecord>();
                      for (const s of pickable) {
                        const key = s.name.toLowerCase();
                        const prev = latestByName.get(key);
                        if (!prev || s.iterationRound > prev.iterationRound || s.version > prev.version) {
                          latestByName.set(key, s);
                        }
                      }
                      setSelectedIds(Array.from(latestByName.values()).slice(0, limit).map((s) => s.id));
                    }}
                  >
                    Latest Version Each
                  </button>
                </>
              )}
              <button className="btn btn-sm" type="button" onClick={() => setSelectedIds([])}>
                Clear
              </button>
              <button
                className="btn btn-sm"
                type="button"
                onClick={() => setShowBuiltins(!showBuiltins)}
              >
                {showBuiltins ? "Hide Built-ins" : `Show Built-ins (${builtinStrategies.length})`}
              </button>
              <SupersededToggle count={superseded} shown={showSuperseded} onToggle={() => setShowSuperseded(!showSuperseded)} />
            </div>
          </div>

          {pickable.length === 0 ? (
            <p style={{ margin: "4px 0 8px", fontSize: 12.5, color: "var(--ink-muted)" }}>
              No custom AI strategies submitted yet. Built-in baselines are shown below.
            </p>
          ) : (
            <div className="checklist-grid">
              {pickable.map((s) => {
                const checked = selectedIds.includes(s.id);
                return (
                  <label
                    key={s.id}
                    className={`check-card ${checked ? "selected" : ""}${s.supersededBy ? " superseded" : ""}`}
                    title={`${s.name} [${s.model}] (${s.version})`}
                  >
                    <input type="checkbox" checked={checked} disabled={!checked && selectedIds.length >= limit} onChange={() => toggleId(s.id)} />
                    <div className="check-card-body">
                      <span className="check-card-name">{s.name}</span>
                      <div className="check-card-meta">
                        <span className={`badge ${s.iterationRound > 1 ? "badge-green" : "badge-amber"} mono`}>
                          R{s.iterationRound}
                        </span>
                        {/* Superseded cards share name and model with the one that counts; the version tells them apart. */}
                        <span className="mono" style={{ fontSize: 11.5, color: "var(--ink-muted)" }}>
                          {s.supersededBy ? s.version : s.model}
                        </span>
                        {s.supersededBy && <SupersededBadge version={versionOf(s.supersededBy)} />}
                      </div>
                    </div>
                  </label>
                );
              })}
            </div>
          )}

          {showBuiltins && builtinStrategies.length > 0 && (
            <div style={{ marginTop: 8 }}>
              <label style={{ display: "block", marginBottom: 6 }}>
                Built-in Baselines (Optional)
              </label>
              <div className="checklist-grid" style={{ marginBottom: 0 }}>
                {builtinStrategies.map((s) => {
                  const checked = selectedIds.includes(s.id);
                  return (
                    <label key={s.id} className={`check-card ${checked ? "selected" : ""}`}>
                      <input type="checkbox" checked={checked} disabled={!checked && selectedIds.length >= limit} onChange={() => toggleId(s.id)} />
                      <span>
                        <strong>{s.name}</strong>{" "}
                        <span className="badge badge-blue">Built-in</span>
                      </span>
                    </label>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        <div className="row" style={{ marginBottom: 4 }}>
          <div style={{ width: 200 }}>
            <input
              type="text"
              placeholder="Tournament name (optional)"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <div style={{ width: 170 }}>
            {variant === "tactical-fog" ? (
              <select value="1v1" disabled aria-label="Tournament mode">
                <option value="1v1">2v2 Squad Round-Robin</option>
              </select>
            ) : (
              <select value={mode} onChange={(e) => setMode(e.target.value as "1v1" | "ffa")}>
                <option value="1v1">1v1 Round-Robin</option>
                <option value="ffa">Multi-Tank FFA</option>
              </select>
            )}
          </div>
          <div style={{ width: 140 }}>
            <select value={seedCount} onChange={(e) => setSeedCount(Number(e.target.value))}>
              {[1, 2, 3, 5, 8].map((n) => (
                <option key={n} value={n}>
                  {n} Map Seeds
                </option>
              ))}
            </select>
          </div>
          <div style={{ width: 150 }}>
            <input
              type="number"
              placeholder="Base seed (auto)"
              value={baseSeed}
              onChange={(e) => setBaseSeed(e.target.value)}
            />
          </div>
          <label className="row" style={{ gap: 6, fontSize: 13, cursor: "pointer" }}>
            <input type="checkbox" checked={swapSeats} onChange={(e) => setSwapSeats(e.target.checked)} />
            Swap Seats
          </label>
          <button className="btn btn-primary" disabled={submitting || !validSelection} onClick={handleRun}>
            {submitting ? "Queueing..." : "Run Tournament"}
          </button>
        </div>
      </div>

      {targetId && (
        <div className="grid-main">
          {!activeTour ? (
            <div className="card">
              {detailError?.id === targetId ? (
                <div className="alert alert-err" role="alert">
                  {detailError.message}{" "}
                  <button className="btn btn-sm" onClick={() => setDetailRetry(n => n + 1)}>Retry</button>
                </div>
              ) : "Loading tournament details…"}
            </div>
          ) : (
          <div className="card">
            <div className="card-title">
              <span>
                {activeTour.name} — Bradley-Terry Standings{" "}
                {activeTour.evalRole === "feedback" && (
                  <span className="badge badge-neutral" title={FEEDBACK_HINT}>Feedback — not official</span>
                )}
                {activeTour.evalRole === "final" && (
                  <span className="badge badge-blue" title="The experiment's official score; see its Auto Eval page for intervals">
                    Official final evaluation
                  </span>
                )}
              </span>
              <div className="row" style={{ gap: 6 }}>
                <LiveRefreshBadge
                  active={(activeTour.status === "queued" || activeTour.status === "running") && !pollError}
                  intervalSec={1.5}
                  lastSyncedAt={lastSyncedAt}
                  inactiveLabel={
                    pollError
                      ? "Refresh stalled"
                      : activeTour.status === "completed" || activeTour.status === "failed"
                        ? "Finished · idle"
                        : "Auto-refresh off"
                  }
                />
                {distinctCustomPrompts.length > 1 && (
                  <span className="badge badge-amber">Mixed Prompt Versions</span>
                )}
                <span
                  className={`badge ${
                    activeTour.status === "completed"
                      ? "badge-green"
                      : activeTour.status === "failed"
                        ? "badge-red"
                        : "badge-amber"
                  }`}
                >
                  {activeTour.status.toUpperCase()} · {activeTour.completedMatches}/{activeTour.totalMatches}
                </span>
                <span className="badge badge-blue mono">{activeTour.computeTarget}</span>
                {activeTour.background && (activeTour.status === "queued" || activeTour.status === "running") && (
                  <span className="badge badge-neutral" title="Leased only to workers with nothing else to run; never run by the server">
                    Background
                  </span>
                )}
                {activeTour.pairCount !== undefined && (
                  <span className="badge badge-neutral mono" title="Only these pairs play, each on seeds of its own">
                    {activeTour.pairCount} pairs
                  </span>
                )}
                {activeTour.uncalibratedWorkers?.length ? (
                  <span
                    className="badge badge-amber"
                    title="These workers reported no platform or CPU calibration, so their thinking-latency timing is unverified."
                  >
                    Uncalibrated: {activeTour.uncalibratedWorkers.join(", ")}
                  </span>
                ) : null}
                <button className="btn btn-sm" onClick={handleCopyTourLink}>
                  {copiedLink ? "Link Copied!" : "Copy Link"}
                </button>
              </div>
            </div>

            {(activeTour.status === "queued" || activeTour.status === "running") && (
              <div className="alert alert-info">
                <div>
                  <strong>
                    {activeTour.status === "queued" ? "Queued" : "Running"} on{" "}
                    <code>
                      {activeTour.activeWorkers?.length
                        ? activeTour.activeWorkers.join(", ")
                        : activeTour.workerId || activeTour.computeTarget}
                    </code>
                  </strong>{" "}
                  — {activeTour.completedMatches} of {activeTour.totalMatches} matches completed ({progressPct}%).
                  Wave-first schedule updates all competitors&apos; standings live.
                </div>
                {activeTour.routingReason && (
                  <div style={{ fontSize: 12, marginTop: 4 }}>{activeTour.routingReason}</div>
                )}
                <div className="progress-track">
                  <div className="progress-fill" style={{ width: `${progressPct}%` }} />
                </div>
              </div>
            )}

            {activeTour.errorMessage && (
              <div className={`alert ${activeTour.status === "failed" ? "alert-err" : "alert-info"}`}>
                {activeTour.errorMessage}
              </div>
            )}

            {workerMatches.length > 0 && (
              <div className="mono" style={{ fontSize: 12, color: "var(--ink-muted)", marginBottom: 8 }}>
                Matches by worker: {workerMatches.map(([id, n]) => `${id} ${n}`).join(" · ")}
              </div>
            )}

            {copiedIterNotice && (
              <div className="alert alert-ok">
                {copiedIterNotice}
              </div>
            )}

            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>#</th>
                    <th>Strategy</th>
                    <th>Model / Prompt</th>
                    <th>BT Rating</th>
                    <th>W-D-L</th>
                    <th title="Mean score (win 1, draw ½, loss 0) against this tournament's field">Score</th>
                    <th>Iterate</th>
                  </tr>
                </thead>
                <tbody>
                  {activeTour.standings.map((r, i) => (
                    <tr key={r.strategyId}>
                      <td className="mono">
                        <strong>{standingLabels[i]}</strong>
                      </td>
                      <td className="name-wrap" style={{ minWidth: 165 }}>
                        <strong title={r.name}>{r.name}</strong>{" "}
                        {!r.isBuiltin && <RoundBadge round={r.iterationRound} carried={isCarried(activeTour, r)} />}
                        <div className="mono" style={{ fontSize: 11, color: "var(--ink-subtle)" }}>
                          {r.version}
                        </div>
                        {r.parentStrategyId && (() => {
                          const parent = strategies.find((s) => s.id === r.parentStrategyId);
                          return (
                            <div style={{ fontSize: 11, color: "var(--ink-muted)" }}>
                              ↳ from{" "}
                              <a
                                href={gamePath(variant, `submit?strategy=${r.parentStrategyId}`)}
                                onClick={(e) => {
                                  e.preventDefault();
                                  navigateTo(gamePath(variant, `submit?strategy=${r.parentStrategyId}`));
                                }}
                              >
                                {parent ? `${parent.name} R${parent.iterationRound} (${parent.version})` : r.parentStrategyId}
                              </a>
                            </div>
                          );
                        })()}
                      </td>
                      <td className="mono" style={{ fontSize: 11.5 }}>
                        <div>{r.model}</div>
                        <span className="badge badge-neutral">{r.promptVersion}</span>
                      </td>
                      <td className="mono">
                        <RatingValue entry={r} />
                        {r.ratingDelta !== null && (
                          <div style={{ marginTop: 2 }}>
                            <ParentDelta delta={r.ratingDelta} />
                          </div>
                        )}
                      </td>
                      <td className="mono">
                        {r.wins}-{r.draws}-{r.losses}
                      </td>
                      <td className="mono">{meanScore(r)}</td>
                      <td>
                        {!r.isBuiltin ? (
                          <button
                            className="btn btn-secondary btn-sm"
                            disabled={!customStrategies.some((s) => s.id === r.strategyId)}
                            onClick={() => handleCopyIterateForRow(r)}
                          >
                            {copiedIterId === r.strategyId ? "Copied!" : "Copy Iterate"}
                          </button>
                        ) : (
                          <span style={{ color: "var(--ink-subtle)", fontSize: 12 }}>Built-in</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {activeTour.standings.length >= 2 && (
              <div style={{ marginTop: 18 }}>
                <div className="row" style={{ justifyContent: "space-between", marginBottom: 8 }}>
                  <div style={{ fontWeight: 700, fontSize: 14 }}>
                    Head-to-Head Matrix (Row W-D-L vs Column)
                  </div>
                  <span style={{ fontSize: 11.5, color: "var(--ink-subtle)" }}>
                    Click any cell for pair ratings &amp; replays
                  </span>
                </div>
                <div className="table-wrap matrix-wrap">
                  <table className={`matrix-table${activeTour.standings.length > COMPACT_MATRIX_ENTRIES ? " matrix-compact" : ""}`}>
                    <thead>
                      <tr>
                        <th className="matrix-row-head">Strategy</th>
                        {activeTour.standings.map((c, i) => (
                          <th key={c.strategyId} className="matrix-col-head" title={`#${i + 1} ${c.name}`}>
                            #{i + 1}
                            {activeTour.standings.length <= COMPACT_MATRIX_ENTRIES && <div>{shortStrategyName(c.name, 16)}</div>}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {activeTour.standings.map((row, i) => (
                        <tr key={row.strategyId}>
                          <td className="matrix-row-head" title={row.name}>
                            <span className="mono">#{i + 1}</span> <strong>{row.name}</strong>
                            {isCarried(activeTour, row) && <> <RoundBadge round={row.iterationRound} carried /></>}
                          </td>
                          {activeTour.standings.map((col) => {
                            if (row.strategyId === col.strategyId) {
                              return (
                                <td key={col.strategyId} className="matrix-cell" style={{ color: "var(--ink-subtle)" }}>
                                  —
                                </td>
                              );
                            }
                            const cell = activeTour.matrix[row.strategyId]?.[col.strategyId];
                            const w = cell?.wins ?? 0;
                            const d = cell?.draws ?? 0;
                            const l = cell?.losses ?? 0;
                            const total = w + d + l;
                            const tone =
                              total === 0 ? "neutral" : w > l ? "win" : l > w ? "loss" : "even";
                            return (
                              <td key={col.strategyId} className="mono matrix-cell">
                                <button
                                  type="button"
                                  className={`matrix-cell-btn matrix-tone-${tone}`}
                                  title={`${row.name} vs ${col.name}: ${w}W-${d}D-${l}L — click to inspect`}
                                  onClick={() => setH2hPair({ rowId: row.strategyId, colId: col.strategyId })}
                                >
                                  {w}-{d}-{l}
                                </button>
                              </td>
                            );
                          })}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
          )}

          <div className="card">
            <div className="card-title">
              <span>Tournament Matches &amp; History</span>
            </div>
            {activeTour && activeMatches.length > 0 && (() => {
              const filteredTourMatches = applyMatchFilters(activeMatches, matchFilter);
              return (
                <div style={{ marginBottom: 14 }}>
                  <div className="row" style={{ justifyContent: "space-between", marginBottom: 6 }}>
                    <div style={{ fontSize: 12, fontWeight: 700, color: "var(--ink-muted)" }}>
                      Tournament Replays ({hasActiveMatchFilters(matchFilter) ? `${filteredTourMatches.length} / ${activeMatches.length}` : activeMatches.length})
                    </div>
                    {activeTour.totalMatches > LIVE_REPLAY_LIMIT &&
                      (activeTour.status === "queued" || activeTour.status === "running") && (
                      <small>This list refreshes when the tournament finishes.</small>
                    )}
                  </div>
                  <MatchFilterBar
                    variant={activeTour.gameVariant || variant}
                    matches={activeMatches}
                    filteredCount={filteredTourMatches.length}
                    filter={matchFilter}
                    onChange={updateMatchFilter}
                    compact
                  />
                  {filteredTourMatches.length === 0 ? (
                    <div className="match-filter-empty">
                      <p>No tournament matches match the current filters.</p>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => updateMatchFilter({ ...EMPTY_MATCH_FILTER })}
                      >
                        Clear filters
                      </button>
                    </div>
                  ) : (
                    <div className="event-feed" style={{ maxHeight: 360 }}>
                      {filteredTourMatches.slice(0, replayRows).map((m) => {
                        const cleanWin = stripVersionSuffix(m.winnerName);
                        return (
                          <div
                            key={m.id}
                            className="event-row row"
                            style={{ justifyContent: "space-between", flexWrap: "nowrap", gap: 8, alignItems: "flex-start" }}
                          >
                            <div className="matchup-stack" style={{ flex: 1 }}>
                              <div className="matchup-line" title={m.participants.map((p) => `${p.name} [${p.model}]`).join(" vs ")}>
                                {m.participants.map((p, idx) => (
                                  <React.Fragment key={p.seat}>
                                    {idx > 0 && <span className="matchup-vs">vs</span>}
                                    <span>{p.name}</span>
                                  </React.Fragment>
                                ))}
                              </div>
                              <div className="match-meta-line mono">
                                <button
                                  type="button"
                                  className="match-meta-link"
                                  title="Filter tournament replays on this map seed"
                                  onClick={() => updateMatchFilter({ ...matchFilter, seed: String(m.seed) })}
                                >
                                  #{m.seed}
                                </button>
                                <span>· {m.totalTicks}t · {m.outcome === "win" ? `Won by ${cleanWin}` : "Draw"}</span>
                                {m.workerId && <span title="Worker that ran this match">· {m.workerId}</span>}
                                {Array.from(new Set(m.participants.map((p) => (p.model || "unknown").trim()))).map(
                                  (model) => {
                                    const selected = matchFilter.models.includes(model);
                                    return (
                                      <button
                                        key={model}
                                        type="button"
                                        className={`match-model-tag ${selected ? "active" : ""}`}
                                        title={`Toggle model filter ${model}`}
                                        onClick={() =>
                                          updateMatchFilter({
                                            ...matchFilter,
                                            models: selected
                                              ? matchFilter.models.filter((x) => x !== model)
                                              : [...matchFilter.models, model]
                                          })
                                        }
                                      >
                                        {model}
                                      </button>
                                    );
                                  }
                                )}
                              </div>
                              <MatchTraitBadges match={m} />
                            </div>
                            <a
                              className="btn btn-sm"
                              style={{ flexShrink: 0 }}
                              href={gamePath(m.gameVariant || variant, `matches/${m.id}`)}
                              onClick={(e) => {
                                if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                                e.preventDefault();
                                setModalReplay({ matchId: m.id, matches: filteredTourMatches });
                              }}
                            >
                              Replay
                            </a>
                          </div>
                        );
                      })}
                      {filteredTourMatches.length > replayRows && (
                        <button type="button" className="btn btn-sm" onClick={() => setReplayRows((n) => n + REPLAY_ROWS)}>
                          Show {Math.min(REPLAY_ROWS, filteredTourMatches.length - replayRows)} more
                          ({filteredTourMatches.length - replayRows} not shown)
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })()}

            <div style={{ fontSize: 12, fontWeight: 700, color: "var(--ink-muted)", marginBottom: 6 }}>
              Past Tournaments ({tournaments.length})
            </div>
            <div className="event-feed" style={{ maxHeight: 220 }}>
              {tournaments.map((t) => (
                <div
                  key={t.id}
                  className="event-row row"
                  style={{ justifyContent: "space-between", cursor: "pointer" }}
                  onClick={() => navigateTo(gamePath(t.gameVariant || variant, `tournaments/${t.id}`))}
                >
                  <div>
                    <strong>{t.name}</strong>
                    <div className="mono" style={{ fontSize: 11, color: "var(--ink-subtle)" }}>
                      {t.completedMatches}/{t.totalMatches} · {t.computeTarget} · Leader: {t.standings[0]?.name || "—"}
                    </div>
                  </div>
                  <span
                    className={`badge ${
                      t.status === "completed"
                        ? "badge-green"
                        : t.status === "failed"
                          ? "badge-red"
                          : "badge-amber"
                    }`}
                  >
                    {t.status}
                  </span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {activeTour && h2hPair && !modalReplay && (() => {
        const row = activeTour.standings.find((s) => s.strategyId === h2hPair.rowId);
        const col = activeTour.standings.find((s) => s.strategyId === h2hPair.colId);
        if (!row || !col) return null;
        return (
          <H2HModal
            variant={activeTour.gameVariant || variant}
            row={row}
            col={col}
            matches={activeMatches}
            gamePath={gamePath}
            onWatchMatch={(matchId, pairMatches) =>
              setModalReplay({ matchId, matches: pairMatches, fromH2H: true })
            }
            onClose={() => setH2hPair(null)}
          />
        );
      })()}

      <ReplayModal
        envId={activeTour?.envId || activeMatches[0]?.envId}
        matches={modalReplay?.matches ?? []}
        activeMatchId={modalReplay?.matchId ?? null}
        gamePath={gamePath}
        onSelectMatch={(matchId) =>
          setModalReplay((prev) => (prev ? { ...prev, matchId } : null))
        }
        onClose={() => setModalReplay(null)}
        backLabel={modalReplay?.fromH2H ? "Back to H2H" : undefined}
        onBack={modalReplay?.fromH2H ? () => setModalReplay(null) : undefined}
      />
    </div>
  );
};
