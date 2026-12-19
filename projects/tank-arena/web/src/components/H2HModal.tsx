import React, { useEffect } from "react";
import type { GameVariant, MatchSummary, TournamentSummary } from "../../../src/shared/types";
import { stripVersionSuffix } from "../format";
import { computeH2HBreakdown, totalStalledTicks } from "../matchFilters";
import { MatchTraitBadges } from "./MatchFilterBar";

type StandingRow = TournamentSummary["standings"][number];

interface Props {
  variant: GameVariant;
  row: StandingRow;
  col: StandingRow;
  matches: MatchSummary[];
  gamePath: (variant: GameVariant, subPath?: string) => string;
  onWatchMatch: (matchId: string, pairMatches: MatchSummary[]) => void;
  onClose: () => void;
}

export const H2HModal: React.FC<Props> = ({
  variant,
  row,
  col,
  matches,
  gamePath,
  onWatchMatch,
  onClose
}) => {
  const h2h = computeH2HBreakdown(matches, row.strategyId, col.strategyId);
  const ratingGap = row.rating - col.rating;
  const seat0Label = variant === "tactical-fog" ? "Red Squad" : "Seat 0";
  const seat1Label = variant === "tactical-fog" ? "Blue Squad" : "Seat 1";

  useEffect(() => {
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("keydown", onKey);
    };
  }, [onClose]);

  return (
    <div
      className="ux-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Head-to-Head Matchup Details"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="ux-modal-panel ux-h2h-panel">
        <div className="ux-modal-header">
          <div className="ux-modal-heading">
            <div className="ux-modal-title">
              <span>{row.name}</span>
              <span className="matchup-vs">vs</span>
              <span>{col.name}</span>
            </div>
            <div className="ux-modal-sub mono">
              Head-to-Head Breakdown · {h2h.matches.length} matches across {h2h.bySeed.length} seeds
            </div>
          </div>
          <button
            type="button"
            className="ux-modal-close"
            aria-label="Close head-to-head modal"
            onClick={onClose}
          >
            ×
          </button>
        </div>

        <div className="ux-modal-body">
          <div className="h2h-scorecard">
            <div className="h2h-fighter">
              <div className="h2h-fighter-name">{row.name}</div>
              <div className="h2h-fighter-meta mono">
                {row.model} · {row.promptVersion}
              </div>
              <div className="h2h-fighter-rating mono">
                BT <strong>{row.rating}</strong>{" "}
                <span className={`badge ${ratingGap >= 0 ? "badge-green" : "badge-red"}`}>
                  {ratingGap >= 0 ? `+${ratingGap}` : ratingGap}
                </span>
              </div>
            </div>

            <div className="h2h-center-score">
              <div className="h2h-wdl mono">
                <span className="h2h-win">{h2h.rowWins}</span>
                <span className="h2h-sep">-</span>
                <span className="h2h-draw">{h2h.draws}</span>
                <span className="h2h-sep">-</span>
                <span className="h2h-loss">{h2h.colWins}</span>
              </div>
              <div className="h2h-pct mono">
                {h2h.rowScorePct}% score for {row.name}
              </div>
            </div>

            <div className="h2h-fighter h2h-fighter-right">
              <div className="h2h-fighter-name">{col.name}</div>
              <div className="h2h-fighter-meta mono">
                {col.model} · {col.promptVersion}
              </div>
              <div className="h2h-fighter-rating mono">
                BT <strong>{col.rating}</strong>
              </div>
            </div>
          </div>

          <div className="h2h-metrics-strip mono">
            <div className="h2h-stat-pill">
              <span className="h2h-stat-lbl">{row.name} as {seat0Label}</span>
              <strong>
                {h2h.rowAsSeat0.wins}W-{h2h.rowAsSeat0.draws}D-{h2h.rowAsSeat0.losses}L
              </strong>
            </div>
            <div className="h2h-stat-pill">
              <span className="h2h-stat-lbl">{row.name} as {seat1Label}</span>
              <strong>
                {h2h.rowAsSeat1.wins}W-{h2h.rowAsSeat1.draws}D-{h2h.rowAsSeat1.losses}L
              </strong>
            </div>
            <div className="h2h-stat-pill">
              <span className="h2h-stat-lbl">Avg Length</span>
              <strong>{h2h.avgTicks}t ({(h2h.avgTicks * 0.05).toFixed(1)}s)</strong>
            </div>
            <div className="h2h-stat-pill">
              <span className="h2h-stat-lbl">Total Stalls</span>
              <strong>{h2h.totalStalls}t</strong>
            </div>
          </div>

          {h2h.bySeed.length === 0 ? (
            <div className="match-filter-empty">
              <p>No recorded matches between these two strategies yet.</p>
            </div>
          ) : (
            <div className="h2h-seed-groups">
              {h2h.bySeed.map((group) => (
                <div key={group.seed} className="h2h-seed-group">
                  <div className="h2h-seed-title mono">Map Seed #{group.seed}</div>
                  <div className="h2h-seed-matches">
                    {group.matches.map((m) => {
                      const seat0 = m.participants.find((p) => p.seat === 0) || m.participants[0];
                      const seat1 = m.participants.find((p) => p.seat === 1) || m.participants[1];
                      const cleanWin = stripVersionSuffix(m.winnerName);
                      const rowWon = m.outcome === "win" && m.winnerStrategyId === row.strategyId;
                      const colWon = m.outcome === "win" && m.winnerStrategyId === col.strategyId;
                      const stalls = totalStalledTicks(m);
                      const matchHref = gamePath(m.gameVariant || variant, `matches/${m.id}`);
                      return (
                        <div key={m.id} className="h2h-match-card">
                          <div className="h2h-match-info">
                            <div className="h2h-match-sides">
                              <span className="h2h-side-tag h2h-side-red">{seat0Label}</span>
                              <strong>{seat0?.name}</strong>
                              <span className="matchup-vs">vs</span>
                              <span className="h2h-side-tag h2h-side-blue">{seat1Label}</span>
                              <strong>{seat1?.name}</strong>
                            </div>
                            <div className="match-meta-line mono">
                              <span>{m.totalTicks}t ({(m.totalTicks * 0.05).toFixed(1)}s)</span>
                              {stalls > 0 && <span>· {stalls}t stall</span>}
                              <span>
                                ·{" "}
                                {m.outcome === "win" ? (
                                  <span className={`badge ${rowWon ? "badge-green" : colWon ? "badge-red" : "badge-neutral"}`}>
                                    Won by {cleanWin}
                                  </span>
                                ) : (
                                  <span className="badge badge-amber">Draw</span>
                                )}
                              </span>
                            </div>
                            <MatchTraitBadges match={m} />
                          </div>
                          <a
                            className="btn btn-sm"
                            href={matchHref}
                            onClick={(e) => {
                              if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                              e.preventDefault();
                              onWatchMatch(m.id, h2h.matches);
                            }}
                          >
                            Watch
                          </a>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
