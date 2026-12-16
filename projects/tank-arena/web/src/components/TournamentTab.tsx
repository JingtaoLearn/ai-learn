import React, { useEffect, useState } from "react";
import type {
  ComputeStatusResponse,
  GameVariant,
  MatchSummary,
  StrategyRecord,
  TournamentSummary
} from "../../../src/shared/types";
import { api } from "../api";
import { buildClientIteratePrompt } from "../iteratePrompt";
import { gamePath, navigateTo, replaceTo } from "../router";
import { shortStrategyName, stripVersionSuffix } from "../format";

interface Props {
  variant: GameVariant;
  strategies: StrategyRecord[];
  tournaments: TournamentSummary[];
  computeStatus: ComputeStatusResponse | null;
  initialTournamentId?: string;
  onTournamentCreated: () => void;
}

export const TournamentTab: React.FC<Props> = ({
  variant,
  strategies,
  tournaments,
  computeStatus,
  initialTournamentId,
  onTournamentCreated
}) => {
  const [name, setName] = useState("");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [mode, setMode] = useState<"1v1" | "ffa">("1v1");
  const [seedCount, setSeedCount] = useState(3);
  const [baseSeed, setBaseSeed] = useState("");
  const [swapSeats, setSwapSeats] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [copiedIterId, setCopiedIterId] = useState<string | null>(null);
  const [copiedIterNotice, setCopiedIterNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [activeTour, setActiveTour] = useState<TournamentSummary | null>(null);
  const [activeMatches, setActiveMatches] = useState<MatchSummary[]>([]);

  const [selectionInitialized, setSelectionInitialized] = useState(false);
  const [showBuiltins, setShowBuiltins] = useState(false);

  const customStrategies = strategies.filter((s) => !s.isBuiltin);
  const builtinStrategies = strategies.filter((s) => s.isBuiltin);

  useEffect(() => {
    setSelectionInitialized(false);
    setActiveTour(null);
    setActiveMatches([]);
    if (variant === "tactical-fog") setMode("1v1");
  }, [variant]);

  useEffect(() => {
    if (selectionInitialized || strategies.length < 2) return;
    setSelectionInitialized(true);
    if (customStrategies.length >= 2) {
      // Never auto-select built-ins once real submitted strategies exist
      setSelectedIds(customStrategies.slice(0, 8).map((s) => s.id));
    } else if (customStrategies.length === 1) {
      const sniper = builtinStrategies.find((s) => s.name === "RicochetSniper") || builtinStrategies[0];
      setSelectedIds(sniper ? [customStrategies[0].id, sniper.id] : [customStrategies[0].id]);
      setShowBuiltins(true);
    } else {
      setSelectedIds(strategies.slice(0, Math.min(4, strategies.length)).map((s) => s.id));
      setShowBuiltins(true);
    }
  }, [strategies, customStrategies, builtinStrategies, selectionInitialized]);

  // Initial load or route change for /tournaments/:id
  useEffect(() => {
    const targetId = initialTournamentId || (!activeTour && tournaments[0]?.id);
    if (!targetId) return;
    if (activeTour?.id === targetId && (activeMatches.length > 0 || activeTour.status === "queued")) return;
    let cancelled = false;
    api
      .getTournament(targetId)
      .then((res) => {
        if (cancelled) return;
        setActiveTour(res.tournament);
        setActiveMatches(res.matches);
        if (initialTournamentId) {
          const canonical = gamePath(res.tournament.gameVariant, `tournaments/${res.tournament.id}`);
          if (window.location.pathname !== canonical) replaceTo(canonical);
        }
      })
      .catch(() => {
        if (cancelled) return;
        const local = tournaments.find((t) => t.id === targetId);
        if (local) setActiveTour(local);
      });
    return () => {
      cancelled = true;
    };
  }, [initialTournamentId, tournaments, activeTour?.id, activeMatches.length, activeTour?.status]);

  // Live polling while active tournament is queued or running
  useEffect(() => {
    if (!activeTour) return;
    if (activeTour.status !== "queued" && activeTour.status !== "running") return;

    const id = activeTour.id;
    let cancelled = false;
    const timer = window.setInterval(() => {
      api
        .getTournament(id)
        .then((res) => {
          if (cancelled) return;
          setActiveTour(res.tournament);
          setActiveMatches(res.matches);
          if (res.tournament.status === "completed" || res.tournament.status === "failed") {
            onTournamentCreated();
          }
        })
        .catch(() => {});
    }, 1500);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [activeTour?.id, activeTour?.status, onTournamentCreated]);

  const toggleId = (id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const estimatedGames =
    mode === "1v1"
      ? ((selectedIds.length * (selectedIds.length - 1)) / 2) * seedCount * (swapSeats ? 2 : 1)
      : seedCount * (swapSeats ? selectedIds.length : 1);

  const heavyThreshold = computeStatus?.heavyThreshold ?? 8;
  const isHeavy = estimatedGames > heavyThreshold;
  const willUseFeng = isHeavy && Boolean(computeStatus?.remoteOnline);

  const handleRun = async () => {
    setError(null);
    if (selectedIds.length < 2) {
      setError("Select at least 2 strategies.");
      return;
    }
    if (mode === "ffa" && selectedIds.length > 4) {
      setError("Free-for-all mode supports at most 4 strategies per map.");
      return;
    }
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
      setActiveTour(res.tournament);
      setActiveMatches(res.matches || []);
      navigateTo(gamePath(res.tournament.gameVariant, `tournaments/${res.tournament.id}`));
      onTournamentCreated();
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
    if (!activeTour) return;
    const strat = strategies.find((s) => s.id === r.strategyId);
    const text = buildClientIteratePrompt(
      {
        id: r.strategyId,
        gameVariant: variant,
        name: r.name,
        version: r.version,
        iterationRound: r.iterationRound,
        model: r.model,
        author: strat?.author
      },
      {
        id: activeTour.id,
        name: activeTour.name,
        matchCount: r.games
      }
    );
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

  const onlineWorker = computeStatus?.workers.find((w) => w.online);

  return (
    <div>
      <div className="card">
        <div className="card-title">
          <span>Launch Async Round-Robin / Multi-Tank Tournament</span>
          <div className="row" style={{ gap: 6 }}>
            {computeStatus?.remoteOnline ? (
              <span className="badge badge-green">
                feng-learn online ({onlineWorker?.cores ?? "?"}c · load {onlineWorker?.loadAvg1m ?? 0})
              </span>
            ) : (
              <span className="badge badge-neutral">feng-learn offline · local async</span>
            )}
            <span className="badge badge-blue mono">
              Est. {Math.max(0, estimatedGames)} matches → {willUseFeng ? "feng-learn" : "local"}
            </span>
          </div>
        </div>

        <p style={{ marginTop: 0, fontSize: 12.5, color: "var(--ink-muted)" }}>
          All tournaments run asynchronously with live progress (no 60s timeout). Light cups (&le; {heavyThreshold}{" "}
          matches) always stay on local <code>ailearn</code>; heavy cups (&gt; {heavyThreshold} matches) automatically
          offload to <code>feng-learn</code> whenever it is online and gracefully fall back to local if it powers off.
        </p>

        {error && <div className="alert alert-err">{error}</div>}

        <div className="field">
          <div className="row" style={{ justifyContent: "space-between", marginBottom: 6 }}>
            <label style={{ margin: 0 }}>
              Submitted AI Strategies ({selectedIds.length} selected)
            </label>
            <div className="row" style={{ gap: 6 }}>
              {customStrategies.length > 0 && (
                <>
                  <button
                    className="btn btn-sm"
                    type="button"
                    onClick={() => setSelectedIds(customStrategies.slice(0, 8).map((s) => s.id))}
                  >
                    Select All Custom ({Math.min(8, customStrategies.length)})
                  </button>
                  <button
                    className="btn btn-sm"
                    type="button"
                    onClick={() => {
                      const latestByName = new Map<string, StrategyRecord>();
                      for (const s of customStrategies) {
                        const key = s.name.toLowerCase();
                        const prev = latestByName.get(key);
                        if (!prev || s.iterationRound > prev.iterationRound || s.version > prev.version) {
                          latestByName.set(key, s);
                        }
                      }
                      setSelectedIds(Array.from(latestByName.values()).slice(0, 8).map((s) => s.id));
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
                onClick={() => setShowBuiltins((v) => !v)}
              >
                {showBuiltins ? "Hide Built-ins" : `Show Built-ins (${builtinStrategies.length})`}
              </button>
            </div>
          </div>

          {customStrategies.length === 0 ? (
            <p style={{ margin: "4px 0 8px", fontSize: 12.5, color: "var(--ink-muted)" }}>
              No custom AI strategies submitted yet. Built-in baselines are shown below.
            </p>
          ) : (
            <div className="checklist-grid">
              {customStrategies.map((s) => {
                const checked = selectedIds.includes(s.id);
                return (
                  <label key={s.id} className={`check-card ${checked ? "selected" : ""}`} title={`${s.name} [${s.model}] (${s.version})`}>
                    <input type="checkbox" checked={checked} onChange={() => toggleId(s.id)} />
                    <div className="check-card-body">
                      <span className="check-card-name">{s.name}</span>
                      <div className="check-card-meta">
                        <span className={`badge ${s.iterationRound > 1 ? "badge-green" : "badge-amber"} mono`}>
                          R{s.iterationRound}
                        </span>
                        <span className="mono" style={{ fontSize: 11.5, color: "var(--ink-muted)" }}>
                          {s.model}
                        </span>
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
                Built-in Baselines (Optional — unchecked by default)
              </label>
              <div className="checklist-grid" style={{ marginBottom: 0 }}>
                {builtinStrategies.map((s) => {
                  const checked = selectedIds.includes(s.id);
                  return (
                    <label key={s.id} className={`check-card ${checked ? "selected" : ""}`}>
                      <input type="checkbox" checked={checked} onChange={() => toggleId(s.id)} />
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
          <button className="btn btn-primary" disabled={submitting} onClick={handleRun}>
            {submitting ? "Queueing..." : "Run Tournament"}
          </button>
        </div>
      </div>

      {activeTour && (
        <div className="grid-main">
          <div className="card">
            <div className="card-title">
              <span>{activeTour.name} — Bradley-Terry Standings</span>
              <div className="row" style={{ gap: 6 }}>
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
                <span className="badge badge-blue mono">
                  {activeTour.computeTarget === "feng-learn" ? "feng-learn" : "local"}
                </span>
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
                    <code>{activeTour.workerId || activeTour.computeTarget}</code>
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
                    <th>Score %</th>
                    <th>Iterate</th>
                  </tr>
                </thead>
                <tbody>
                  {activeTour.standings.map((r, i) => (
                    <tr key={r.strategyId}>
                      <td className="mono">
                        <strong>{i + 1}</strong>
                      </td>
                      <td className="name-wrap" style={{ minWidth: 165 }}>
                        <strong title={r.name}>{r.name}</strong>{" "}
                        {!r.isBuiltin && (
                          <span className={`badge ${r.iterationRound > 1 ? "badge-green" : "badge-amber"} mono`}>
                            R{r.iterationRound}
                          </span>
                        )}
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
                        <strong>{r.rating}</strong>
                        {r.ratingDelta !== null && (
                          <div style={{ marginTop: 2 }}>
                            <span className={`badge ${r.ratingDelta >= 0 ? "badge-green" : "badge-red"}`}>
                              {r.ratingDelta >= 0 ? `+${r.ratingDelta}` : r.ratingDelta}
                            </span>
                          </div>
                        )}
                      </td>
                      <td className="mono">
                        {r.wins}-{r.draws}-{r.losses}
                      </td>
                      <td className="mono">{r.winRate}%</td>
                      <td>
                        {!r.isBuiltin ? (
                          <button
                            className="btn btn-secondary btn-sm"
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
                <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 8 }}>
                  Head-to-Head Matrix (Row Wins-Draws-Losses vs Column)
                </div>
                <div className="table-wrap">
                  <table className="matrix-table">
                    <thead>
                      <tr>
                        <th className="matrix-row-head">Strategy</th>
                        {activeTour.standings.map((c) => (
                          <th key={c.strategyId} className="matrix-col-head" title={c.name}>
                            {shortStrategyName(c.name, 16)}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {activeTour.standings.map((row) => (
                        <tr key={row.strategyId}>
                          <td className="matrix-row-head" title={row.name}>
                            <strong>{row.name}</strong>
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
                            return (
                              <td key={col.strategyId} className="mono matrix-cell">
                                {cell ? `${cell.wins}-${cell.draws}-${cell.losses}` : "0-0-0"}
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

          <div className="card">
            <div className="card-title">
              <span>Tournament Matches &amp; History</span>
            </div>
            {activeMatches.length > 0 && (
              <div style={{ marginBottom: 14 }}>
                <div style={{ fontSize: 12, fontWeight: 700, color: "var(--ink-muted)", marginBottom: 6 }}>
                  Click any match to open 2D Replay ({activeMatches.length})
                </div>
                <div className="event-feed" style={{ maxHeight: 260 }}>
                  {activeMatches.map((m) => {
                    const cleanWin = stripVersionSuffix(m.winnerName);
                    return (
                      <div
                        key={m.id}
                        className="event-row row"
                        style={{ justifyContent: "space-between", flexWrap: "nowrap", gap: 8 }}
                      >
                        <div className="matchup-stack" style={{ flex: 1 }}>
                          <div className="matchup-line" title={m.participants.map((p) => p.name).join(" vs ")}>
                            {m.participants.map((p, idx) => (
                              <React.Fragment key={p.seat}>
                                {idx > 0 && <span className="matchup-vs">vs</span>}
                                <span>{p.name}</span>
                              </React.Fragment>
                            ))}
                          </div>
                          <div className="mono" style={{ fontSize: 11, color: "var(--ink-subtle)" }}>
                            seed #{m.seed} · {m.outcome === "win" ? `Won by ${cleanWin}` : "Draw"}
                          </div>
                        </div>
                        <a
                          className="btn btn-sm"
                          style={{ flexShrink: 0 }}
                          href={gamePath(m.gameVariant || variant, `matches/${m.id}`)}
                          onClick={(e) => {
                            e.preventDefault();
                            navigateTo(gamePath(m.gameVariant || variant, `matches/${m.id}`));
                          }}
                        >
                          Replay
                        </a>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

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
    </div>
  );
};
