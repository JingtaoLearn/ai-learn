import React, { useEffect, useState } from "react";
import type { MatchReplay, MatchSummary, StrategyRecord } from "../../../src/shared/types";
import { api } from "../api";
import { navigateTo } from "../router";
import { ArenaCanvas } from "./ArenaCanvas";

interface Props {
  strategies: StrategyRecord[];
  matches: MatchSummary[];
  activeMatchId: string | null;
  activeReplay: MatchReplay | null;
  loadingReplay: boolean;
  onSelectReplay: (matchId: string, replay: MatchReplay) => void;
  onMatchCreated: () => void;
}

export const ArenaTab: React.FC<Props> = ({
  strategies,
  matches,
  activeMatchId,
  activeReplay,
  loadingReplay,
  onSelectReplay,
  onMatchCreated
}) => {
  const [seatCount, setSeatCount] = useState<2 | 3 | 4>(2);
  const [seats, setSeats] = useState<string[]>([]);
  const [seedInput, setSeedInput] = useState<string>("");
  const [running, setRunning] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (strategies.length >= 2 && seats.length === 0) {
      const custom = strategies.filter((s) => !s.isBuiltin);
      if (custom.length >= 2) {
        setSeats([
          custom[0].id,
          custom[1].id,
          custom[2]?.id || strategies[0].id,
          custom[3]?.id || strategies[1].id
        ]);
        return;
      }
      const sniper = strategies.find((s) => s.name === "RicochetSniper");
      const dodger = strategies.find((s) => s.name === "PhantomDodger");
      const chaser = strategies.find((s) => s.name === "ChaserBot");
      const dummy = strategies.find((s) => s.name === "TargetDummy");
      setSeats([
        sniper?.id || strategies[0].id,
        dodger?.id || strategies[1].id,
        chaser?.id || strategies[0].id,
        dummy?.id || strategies[1].id
      ]);
    }
  }, [strategies, seats.length]);

  const handleRun = async () => {
    setError(null);
    const chosen = seats.slice(0, seatCount);
    if (chosen.length < 2 || chosen.some((id) => !id)) {
      setError("Please select a valid strategy for every seat.");
      return;
    }
    setRunning(true);
    try {
      const seed = seedInput.trim() ? Number(seedInput.trim()) : undefined;
      const res = await api.runMatch({ strategyIds: chosen, seed });
      onSelectReplay(res.summary.id, res.replay);
      navigateTo(`/matches/${res.summary.id}`);
      onMatchCreated();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunning(false);
    }
  };

  const handleCopyMatchLink = async () => {
    if (!activeMatchId) return;
    try {
      await navigator.clipboard.writeText(`${window.location.origin}/matches/${activeMatchId}`);
      setCopiedLink(true);
      window.setTimeout(() => setCopiedLink(false), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <div className="grid-main">
      <div>
        <div className="card">
          <div className="card-title">
            <span>Quick Match Launcher</span>
            <div className="row" style={{ gap: 6 }}>
              {([2, 3, 4] as const).map((n) => (
                <button
                  key={n}
                  className={`btn btn-sm ${seatCount === n ? "btn-secondary" : ""}`}
                  onClick={() => setSeatCount(n)}
                >
                  {n === 2 ? "1v1 Duel" : `${n}-Tank FFA`}
                </button>
              ))}
            </div>
          </div>

          {error && <div className="alert alert-err">{error}</div>}

          <div className="grid-2" style={{ gap: 10, marginBottom: 12 }}>
            {Array.from({ length: seatCount }).map((_, idx) => (
              <div className="field" key={idx} style={{ marginBottom: 0 }}>
                <label>Seat {idx + 1}</label>
                <select
                  value={seats[idx] || ""}
                  onChange={(e) => {
                    const next = [...seats];
                    next[idx] = e.target.value;
                    setSeats(next);
                  }}
                >
                  {strategies.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name} [{s.model}] ({s.version})
                    </option>
                  ))}
                </select>
              </div>
            ))}
          </div>

          <div className="row">
            <div style={{ width: 170 }}>
              <input
                type="number"
                placeholder="Map seed (random)"
                value={seedInput}
                onChange={(e) => setSeedInput(e.target.value)}
              />
            </div>
            <button className="btn btn-primary" disabled={running} onClick={handleRun}>
              {running ? "Simulating..." : "Run Match"}
            </button>
            {activeReplay && (
              <button
                className="btn"
                disabled={running}
                onClick={() => setSeedInput(String(activeReplay.seed))}
              >
                Use Seed #{activeReplay.seed}
              </button>
            )}
          </div>
        </div>

        <div className="card">
          <div className="card-title">
            <span>2D Ricochet Arena &amp; Replay</span>
            {activeMatchId && (
              <div className="row" style={{ gap: 6 }}>
                <span className="badge badge-neutral mono">{activeMatchId}</span>
                <button className="btn btn-sm" onClick={handleCopyMatchLink}>
                  {copiedLink ? "Link Copied!" : "Copy Match Link"}
                </button>
              </div>
            )}
          </div>
          {loadingReplay ? (
            <div className="canvas-wrap" style={{ padding: 48, textAlign: "center", color: "#d9d4c5" }}>
              Loading match replay...
            </div>
          ) : (
            <ArenaCanvas key={activeMatchId || "empty"} replay={activeReplay} />
          )}
        </div>
      </div>

      <div className="card">
        <div className="card-title">
          <span>Recent Matches</span>
          <span className="badge badge-neutral">{matches.length}</span>
        </div>
        {matches.length === 0 ? (
          <p style={{ color: "var(--ink-muted)", fontSize: 13 }}>
            No matches recorded yet. Launch a match on the left to watch ricochet combat.
          </p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Matchup</th>
                  <th>Result</th>
                  <th>Replay</th>
                </tr>
              </thead>
              <tbody>
                {matches.slice(0, 18).map((m) => (
                  <tr key={m.id}>
                    <td>
                      <div style={{ fontWeight: 600 }}>
                        {m.participants.map((p) => p.name).join(" vs ")}
                      </div>
                      <div className="mono" style={{ fontSize: 11.5, color: "var(--ink-subtle)" }}>
                        seed #{m.seed} · {m.totalTicks} ticks · {m.durationMs}ms
                      </div>
                    </td>
                    <td>
                      {m.outcome === "win" ? (
                        <span className="badge badge-green">{m.winnerName}</span>
                      ) : (
                        <span className="badge badge-amber">Draw</span>
                      )}
                    </td>
                    <td>
                      <a
                        className="btn btn-sm"
                        href={`/matches/${m.id}`}
                        onClick={(e) => {
                          e.preventDefault();
                          navigateTo(`/matches/${m.id}`);
                        }}
                      >
                        Watch
                      </a>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};
