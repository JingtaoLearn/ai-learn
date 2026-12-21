import React from "react";
import type { GameVariant, HeadToHeadCell, RatingEntry, StrategyRecord } from "../../../src/shared/types";
import { gamePath, navigateTo } from "../router";
import { shortStrategyName } from "../format";
import { COMPACT_MATRIX_ENTRIES, rankLabels, RatingValue, SupersededBadge, SupersededToggle } from "./StandingBadges";

interface Props {
  variant: GameVariant;
  standings: RatingEntry[];
  strategies: StrategyRecord[];
  matrix: Record<string, Record<string, HeadToHeadCell>>;
  totalMatches: number;
  selectedPromptVersion: string;
  selectedRound: "all" | "initial" | "iterated";
  availablePromptVersions: string[];
  onChangeFilter: (pv: string, round: "all" | "initial" | "iterated") => void;
  onRefresh: () => void;
}

export const LeaderboardTab: React.FC<Props> = ({
  variant,
  standings,
  strategies,
  matrix,
  totalMatches,
  selectedPromptVersion,
  selectedRound,
  availablePromptVersions,
  onChangeFilter,
  onRefresh
}) => {
  const [showSuperseded, setShowSuperseded] = React.useState(false);
  const superseded = standings.filter((r) => r.supersededBy).length;
  const shown = showSuperseded ? standings : standings.filter((r) => !r.supersededBy);
  const labels = rankLabels(shown);
  const played = shown.filter((r) => r.games > 0);
  const versionOf = (id: string) => standings.find((r) => r.strategyId === id)?.version;
  return (
    <div>
      <div className="card">
        <div className="card-title">
          <span>Global Bradley-Terry Leaderboard</span>
          <div className="row" style={{ gap: 8 }}>
            <div style={{ width: 175 }}>
              <select
                value={selectedRound}
                onChange={(e) =>
                  onChangeFilter(selectedPromptVersion, e.target.value as "all" | "initial" | "iterated")
                }
                aria-label="Filter by iteration stage"
              >
                <option value="all">All Rounds (R1 &amp; R2+)</option>
                <option value="initial">Round 1 (Initial Build)</option>
                <option value="iterated">Round 2+ (Iterated)</option>
              </select>
            </div>
            <div style={{ width: 225 }}>
              <select
                value={selectedPromptVersion}
                onChange={(e) => onChangeFilter(e.target.value, selectedRound)}
                aria-label="Filter by prompt version"
              >
                <option value="">All Prompt Versions</option>
                {availablePromptVersions.map((pv) => (
                  <option key={pv} value={pv}>
                    Prompt: {pv} (+ Built-ins)
                  </option>
                ))}
              </select>
            </div>
            <span className="badge badge-blue">{totalMatches} matches</span>
            <SupersededToggle count={superseded} shown={showSuperseded} onToggle={() => setShowSuperseded(!showSuperseded)} />
            <button className="btn btn-sm" onClick={onRefresh}>
              Refresh
            </button>
          </div>
        </div>

        {(selectedPromptVersion || selectedRound !== "all") && (
          <div className="alert alert-info">
            Active filters:{" "}
            <strong>
              {selectedRound === "initial"
                ? "Round 1 (Cold-Start Initial Build)"
                : selectedRound === "iterated"
                  ? "Round 2+ (Iterative Optimization)"
                  : "All Rounds"}
            </strong>
            {selectedPromptVersion ? (
              <>
                {" · "}prompt <code className="mono">{selectedPromptVersion}</code>
              </>
            ) : null}{" "}
            (built-in benchmarks kept as rating anchors).
          </div>
        )}

        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Rank</th>
                <th>Strategy &amp; Round</th>
                <th>Model</th>
                <th>Prompt Version</th>
                <th>BT Rating</th>
                <th>&Delta; vs Parent</th>
                <th>W-D-L</th>
                <th>Score %</th>
                <th>Kills</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((r, idx) => (
                <tr key={r.strategyId} className={r.supersededBy ? "superseded" : undefined}>
                  <td className="mono">
                    <strong>{labels[idx]}</strong>
                  </td>
                  <td className="name-wrap" style={{ minWidth: 190 }}>
                    <strong title={r.name}>{r.name}</strong>{" "}
                    {!r.isBuiltin && (
                      <span className={`badge ${r.iterationRound > 1 ? "badge-green" : "badge-amber"} mono`}>
                        R{r.iterationRound}
                      </span>
                    )}{" "}
                    <span className="badge badge-neutral mono">{r.version}</span>{" "}
                    {r.isBuiltin && <span className="badge badge-blue">Built-in</span>}
                    {r.supersededBy && <SupersededBadge version={versionOf(r.supersededBy)} />}
                    {r.parentStrategyId && (() => {
                      const parent = strategies.find((s) => s.id === r.parentStrategyId);
                      return (
                        <div style={{ fontSize: 11.5, color: "var(--ink-muted)", marginTop: 2 }}>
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
                  <td className="mono" style={{ fontSize: 12 }}>
                    {r.model}
                  </td>
                  <td className="mono" style={{ fontSize: 12 }}>
                    <span className="badge badge-neutral">{r.promptVersion}</span>
                  </td>
                  <td className="mono">
                    <RatingValue entry={r} />
                  </td>
                  <td className="mono">
                    {r.ratingDelta === null ? (
                      <span style={{ color: "var(--ink-subtle)" }}>—</span>
                    ) : (
                      <span className={`badge ${r.ratingDelta >= 0 ? "badge-green" : "badge-red"}`}>
                        {r.ratingDelta >= 0 ? `+${r.ratingDelta}` : r.ratingDelta}
                      </span>
                    )}
                  </td>
                  <td className="mono">
                    {r.wins}-{r.draws}-{r.losses}
                  </td>
                  <td className="mono">{r.games > 0 ? `${r.winRate}%` : "—"}</td>
                  <td className="mono">{r.kills}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {played.length >= 2 && (
        <div className="card">
          <div className="card-title">
            <span>Global Head-to-Head Matrix</span>
          </div>
          <div className="table-wrap matrix-wrap">
            <table className={`matrix-table${played.length > COMPACT_MATRIX_ENTRIES ? " matrix-compact" : ""}`}>
              <thead>
                <tr>
                  <th className="matrix-row-head">Strategy</th>
                  {played.map((c) => (
                    <th
                      key={c.strategyId}
                      className="matrix-col-head"
                      title={`${c.name}${!c.isBuiltin ? ` (R${c.iterationRound})` : ""}`}
                    >
                      {shortStrategyName(c.name, 16)}
                      {!c.isBuiltin ? ` R${c.iterationRound}` : ""}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {played.map((row) => (
                  <tr key={row.strategyId} className={row.supersededBy ? "superseded" : undefined}>
                    <td className="matrix-row-head" title={row.name}>
                      <strong>{row.name}</strong>
                      {!row.isBuiltin && (
                        <span className="mono" style={{ fontSize: 11, marginLeft: 4, color: "var(--ink-subtle)" }}>
                          R{row.iterationRound}
                        </span>
                      )}
                    </td>
                    {played.map((col) => {
                      if (row.strategyId === col.strategyId) {
                        return (
                          <td key={col.strategyId} className="matrix-cell" style={{ color: "var(--ink-subtle)" }}>
                            —
                          </td>
                        );
                      }
                      const cell = matrix[row.strategyId]?.[col.strategyId];
                      return (
                        <td key={col.strategyId} className="mono matrix-cell">
                          {cell ? `${cell.wins}-${cell.draws}-${cell.losses}` : "—"}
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
  );
};
