import React, { useEffect, useState } from "react";
import type { MatchSummary, StrategyRecord, TournamentSummary } from "../../../src/shared/types";
import { api } from "../api";

interface Props {
  strategies: StrategyRecord[];
  tournaments: TournamentSummary[];
  onTournamentCreated: () => void;
  onWatchMatch: (matchId: string) => void;
}

export const TournamentTab: React.FC<Props> = ({
  strategies,
  tournaments,
  onTournamentCreated,
  onWatchMatch
}) => {
  const [name, setName] = useState("");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [mode, setMode] = useState<"1v1" | "ffa">("1v1");
  const [seedCount, setSeedCount] = useState(3);
  const [baseSeed, setBaseSeed] = useState("");
  const [swapSeats, setSwapSeats] = useState(true);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeTour, setActiveTour] = useState<TournamentSummary | null>(null);
  const [activeMatches, setActiveMatches] = useState<MatchSummary[]>([]);

  useEffect(() => {
    if (strategies.length >= 2 && selectedIds.length === 0) {
      setSelectedIds(strategies.slice(0, Math.min(4, strategies.length)).map((s) => s.id));
    }
  }, [strategies, selectedIds.length]);

  useEffect(() => {
    if (!activeTour && tournaments.length > 0) {
      setActiveTour(tournaments[0]);
    }
  }, [tournaments, activeTour]);

  const toggleId = (id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const estimatedGames =
    mode === "1v1"
      ? ((selectedIds.length * (selectedIds.length - 1)) / 2) * seedCount * (swapSeats ? 2 : 1)
      : seedCount * (swapSeats ? selectedIds.length : 1);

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
    setRunning(true);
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
      setActiveMatches(res.matches);
      onTournamentCreated();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunning(false);
    }
  };

  return (
    <div>
      <div className="card">
        <div className="card-title">
          <span>Launch Round-Robin / Multi-Tank Tournament</span>
          <span className="badge badge-blue mono">Est. {Math.max(0, estimatedGames)} matches</span>
        </div>

        {error && <div className="alert alert-err">{error}</div>}

        <div className="field">
          <label>Select Competitors ({selectedIds.length} selected)</label>
          <div className="checklist-grid">
            {strategies.map((s) => {
              const checked = selectedIds.includes(s.id);
              return (
                <label key={s.id} className={`check-card ${checked ? "selected" : ""}`}>
                  <input type="checkbox" checked={checked} onChange={() => toggleId(s.id)} />
                  <span>
                    <strong>{s.name}</strong> <span className="mono">v{s.version}</span>
                  </span>
                </label>
              );
            })}
          </div>
        </div>

        <div className="row" style={{ marginBottom: 12 }}>
          <div style={{ width: 200 }}>
            <input
              type="text"
              placeholder="Tournament name (optional)"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <div style={{ width: 150 }}>
            <select value={mode} onChange={(e) => setMode(e.target.value as "1v1" | "ffa")}>
              <option value="1v1">1v1 Round-Robin</option>
              <option value="ffa">Multi-Tank FFA</option>
            </select>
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
            Swap Seats (fair spawns)
          </label>
          <button className="btn btn-primary" disabled={running} onClick={handleRun}>
            {running ? "Running Tournament..." : "Run Tournament"}
          </button>
        </div>
      </div>

      {activeTour && (
        <div className="grid-main">
          <div className="card">
            <div className="card-title">
              <span>{activeTour.name} — Bradley-Terry Standings</span>
              <span className="badge badge-green">
                {activeTour.totalMatches} matches · {activeTour.mode.toUpperCase()}
              </span>
            </div>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>#</th>
                    <th>Strategy</th>
                    <th>BT Rating</th>
                    <th>W-D-L</th>
                    <th>Score %</th>
                    <th>Kills</th>
                    <th>Faults</th>
                  </tr>
                </thead>
                <tbody>
                  {activeTour.standings.map((r, i) => (
                    <tr key={r.strategyId}>
                      <td className="mono">
                        <strong>{i + 1}</strong>
                      </td>
                      <td>
                        <strong>{r.name}</strong> <span className="mono">v{r.version}</span>
                      </td>
                      <td className="mono">
                        <strong>{r.rating}</strong>
                      </td>
                      <td className="mono">
                        {r.wins}-{r.draws}-{r.losses}
                      </td>
                      <td className="mono">{r.winRate}%</td>
                      <td className="mono">{r.kills}</td>
                      <td className="mono">{r.faults}</td>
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
                  <table>
                    <thead>
                      <tr>
                        <th>Strategy</th>
                        {activeTour.standings.map((col) => (
                          <th key={col.strategyId}>{col.name}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {activeTour.standings.map((row) => (
                        <tr key={row.strategyId}>
                          <td>
                            <strong>{row.name}</strong>
                          </td>
                          {activeTour.standings.map((col) => {
                            if (row.strategyId === col.strategyId) {
                              return (
                                <td key={col.strategyId} style={{ color: "var(--ink-subtle)" }}>
                                  —
                                </td>
                              );
                            }
                            const cell = activeTour.matrix[row.strategyId]?.[col.strategyId];
                            return (
                              <td key={col.strategyId} className="mono">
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
              <span>Tournament Matches & History</span>
            </div>
            {activeMatches.length > 0 && (
              <div style={{ marginBottom: 14 }}>
                <div style={{ fontSize: 12, fontWeight: 700, color: "var(--ink-muted)", marginBottom: 6 }}>
                  Click any match to open 2D Replay
                </div>
                <div className="event-feed" style={{ maxHeight: 260 }}>
                  {activeMatches.map((m) => (
                    <div
                      key={m.id}
                      className="event-row row"
                      style={{ justifyContent: "space-between" }}
                    >
                      <div>
                        <strong>{m.participants.map((p) => p.name).join(" vs ")}</strong>
                        <div className="mono" style={{ fontSize: 11, color: "var(--ink-subtle)" }}>
                          seed #{m.seed} · {m.outcome === "win" ? `Won by ${m.winnerName}` : "Draw"}
                        </div>
                      </div>
                      <button className="btn btn-sm" onClick={() => onWatchMatch(m.id)}>
                        Replay
                      </button>
                    </div>
                  ))}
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
                  onClick={() => {
                    setActiveTour(t);
                    setActiveMatches([]);
                  }}
                >
                  <div>
                    <strong>{t.name}</strong>
                    <div className="mono" style={{ fontSize: 11, color: "var(--ink-subtle)" }}>
                      {t.totalMatches} matches · Leader: {t.standings[0]?.name || "—"}
                    </div>
                  </div>
                  <span className="badge badge-neutral">{t.mode}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
