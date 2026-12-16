import React, { useEffect, useState } from "react";
import type { GameVariant, MatchReplay, MatchSummary, StrategyRecord } from "../../../src/shared/types";
import { getGameVariantMeta } from "../../../src/shared/variants";
import { api } from "../api";
import { gamePath, navigateTo } from "../router";
import { stripVersionSuffix } from "../format";
import { ArenaCanvas } from "./ArenaCanvas";
import { TacticalCanvas } from "./TacticalCanvas";

interface Props {
  variant: GameVariant;
  strategies: StrategyRecord[];
  matches: MatchSummary[];
  activeMatchId: string | null;
  activeReplay: MatchReplay | null;
  loadingReplay: boolean;
  replayError: string | null;
  onRetryReplay: () => void;
  onSelectReplay: (summary: MatchSummary, replay: MatchReplay) => void;
  onMatchCreated: () => void;
}

export const ArenaTab: React.FC<Props> = ({
  variant,
  strategies,
  matches,
  activeMatchId,
  activeReplay,
  loadingReplay,
  replayError,
  onRetryReplay,
  onSelectReplay,
  onMatchCreated
}) => {
  const meta = getGameVariantMeta(variant);
  const isTactical = variant === "tactical-fog";
  const [seatCount, setSeatCount] = useState<2 | 3 | 4>(2);
  const [seats, setSeats] = useState<string[]>([]);
  const [seedInput, setSeedInput] = useState<string>("");
  const [running, setRunning] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Reset seats cleanly whenever variant or its strategies list changes
  useEffect(() => {
    if (!meta.supportsFfa) setSeatCount(2);
    if (strategies.length < 2) {
      setSeats([]);
      return;
    }
    const validIds = new Set(strategies.map((s) => s.id));
    if (seats.length >= 2 && seats.slice(0, 2).every((id) => validIds.has(id))) return;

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
    if (isTactical) {
      const pincer = strategies.find((s) => s.name === "ShadowPincer");
      const vanguard = strategies.find((s) => s.name === "IronVanguard");
      setSeats([pincer?.id || strategies[0].id, vanguard?.id || strategies[1].id]);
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
  }, [strategies, isTactical, meta.supportsFfa, seats]);

  const effectiveSeats = meta.supportsFfa ? seatCount : 2;

  const handleRun = async () => {
    setError(null);
    const chosen = seats.slice(0, effectiveSeats);
    if (chosen.length < 2 || chosen.some((id) => !id)) {
      setError("Please select a valid strategy for every seat.");
      return;
    }
    setRunning(true);
    try {
      const seed = seedInput.trim() ? Number(seedInput.trim()) : undefined;
      const res = await api.runMatch({ strategyIds: chosen, seed });
      onSelectReplay(res.summary, res.replay);
      navigateTo(gamePath(res.summary.gameVariant, `matches/${res.summary.id}`));
      onMatchCreated();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunning(false);
    }
  };

  const handleCopyMatchLink = async () => {
    if (!activeMatchId) return;
    const replayVariant = activeReplay?.variant || variant;
    try {
      await navigator.clipboard.writeText(
        `${window.location.origin}${gamePath(replayVariant, `matches/${activeMatchId}`)}`
      );
      setCopiedLink(true);
      window.setTimeout(() => setCopiedLink(false), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  const effectiveReplayVariant: GameVariant = activeReplay?.variant || variant;
  const showTacticalCanvas = effectiveReplayVariant === "tactical-fog";

  return (
    <div className="grid-main">
      <div>
        <div className="card">
          <div className="card-title">
            <span>{isTactical ? "Tactical Fog 2v2 Squad Match Launcher" : "Quick Match Launcher"}</span>
            {meta.supportsFfa ? (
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
            ) : (
              <span className="badge badge-blue">2v2 Fog of War · Unknown Map · Armor · Bushes · Smoke · Ram</span>
            )}
          </div>

          {error && <div className="alert alert-err">{error}</div>}

          <div className="grid-2" style={{ gap: 10, marginBottom: 12 }}>
            {Array.from({ length: effectiveSeats }).map((_, idx) => (
              <div className="field" key={idx} style={{ marginBottom: 0 }}>
                <label>{isTactical ? (idx === 0 ? "Red Squad (2 Tanks)" : "Blue Squad (2 Tanks)") : `Seat ${idx + 1}`}</label>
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
              {running ? "Simulating..." : isTactical ? "Launch 2v2 Tactical Match" : "Run Match"}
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
            <span>{showTacticalCanvas ? "Tactical Fog 2v2 Battlefield & Replay" : "2D Ricochet Arena & Replay"}</span>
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
              Loading match replay {activeMatchId ? `(${activeMatchId})` : ""}...
            </div>
          ) : replayError ? (
            <div className="canvas-wrap" style={{ padding: 36, textAlign: "center", color: "#ffb4aa" }}>
              <div style={{ marginBottom: 10 }}>Failed to load replay: {replayError}</div>
              <button className="btn btn-sm btn-primary" onClick={onRetryReplay}>
                Retry Watch
              </button>
            </div>
          ) : showTacticalCanvas ? (
            <TacticalCanvas key={activeMatchId || "tac-empty"} replay={activeReplay} />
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
            No {meta.label} matches recorded yet. Launch a match on the left to watch.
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
                {matches.slice(0, 18).map((m) => {
                  const cleanWinner = stripVersionSuffix(m.winnerName);
                  return (
                    <tr key={m.id}>
                      <td>
                        <div className="matchup-stack">
                          <div
                            className="matchup-line"
                            title={m.participants.map((p) => p.name).join(" vs ")}
                          >
                            {m.participants.map((p, idx) => (
                              <React.Fragment key={p.seat}>
                                {idx > 0 && <span className="matchup-vs">vs</span>}
                                <span>{p.name}</span>
                              </React.Fragment>
                            ))}
                          </div>
                          <div className="mono" style={{ fontSize: 11.5, color: "var(--ink-subtle)" }}>
                            seed #{m.seed} · {m.totalTicks} ticks · {m.durationMs}ms
                          </div>
                        </div>
                      </td>
                      <td>
                        {m.outcome === "win" ? (
                          <span className="badge badge-green badge-trunc" title={m.winnerName || cleanWinner}>
                            {cleanWinner}
                          </span>
                        ) : (
                          <span className="badge badge-amber">Draw</span>
                        )}
                      </td>
                      <td>
                        <a
                          className="btn btn-sm"
                          href={gamePath(m.gameVariant, `matches/${m.id}`)}
                          onClick={(e) => {
                            e.preventDefault();
                            navigateTo(gamePath(m.gameVariant, `matches/${m.id}`));
                          }}
                        >
                          Watch
                        </a>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};
