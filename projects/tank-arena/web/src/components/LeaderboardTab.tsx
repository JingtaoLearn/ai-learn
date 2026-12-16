import React from "react";
import type { HeadToHeadCell, RatingEntry } from "../../../src/shared/types";

interface Props {
  standings: RatingEntry[];
  matrix: Record<string, Record<string, HeadToHeadCell>>;
  totalMatches: number;
  onRefresh: () => void;
}

export const LeaderboardTab: React.FC<Props> = ({ standings, matrix, totalMatches, onRefresh }) => {
  return (
    <div>
      <div className="card">
        <div className="card-title">
          <span>Global Bradley-Terry Leaderboard</span>
          <div className="row" style={{ gap: 8 }}>
            <span className="badge badge-blue">{totalMatches} matches indexed</span>
            <button className="btn btn-sm" onClick={onRefresh}>
              Refresh
            </button>
          </div>
        </div>

        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Rank</th>
                <th>Strategy</th>
                <th>BT Rating</th>
                <th>Games</th>
                <th>W-D-L</th>
                <th>Score %</th>
                <th>Total Kills</th>
                <th>Faults</th>
              </tr>
            </thead>
            <tbody>
              {standings.map((r, idx) => (
                <tr key={r.strategyId}>
                  <td className="mono">
                    <strong>#{idx + 1}</strong>
                  </td>
                  <td>
                    <strong>{r.name}</strong> <span className="badge badge-neutral mono">v{r.version}</span>{" "}
                    {r.isBuiltin && <span className="badge badge-blue">Built-in</span>}
                  </td>
                  <td className="mono">
                    <strong>{r.rating}</strong>
                  </td>
                  <td className="mono">{r.games}</td>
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
      </div>

      {standings.length >= 2 && totalMatches > 0 && (
        <div className="card">
          <div className="card-title">
            <span>Global Head-to-Head Matrix</span>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Strategy</th>
                  {standings.map((c) => (
                    <th key={c.strategyId}>{c.name}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {standings.map((row) => (
                  <tr key={row.strategyId}>
                    <td>
                      <strong>{row.name}</strong>
                    </td>
                    {standings.map((col) => {
                      if (row.strategyId === col.strategyId) {
                        return (
                          <td key={col.strategyId} style={{ color: "var(--ink-subtle)" }}>
                            —
                          </td>
                        );
                      }
                      const cell = matrix[row.strategyId]?.[col.strategyId];
                      return (
                        <td key={col.strategyId} className="mono">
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
