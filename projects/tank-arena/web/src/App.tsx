import React, { useCallback, useEffect, useState } from "react";
import type {
  HeadToHeadCell,
  MatchReplay,
  MatchSummary,
  RatingEntry,
  StrategyRecord,
  TournamentSummary
} from "../../src/shared/types";
import { api, type ApiSpec } from "./api";
import { ArenaTab } from "./components/ArenaTab";
import { SubmitTab } from "./components/SubmitTab";
import { TournamentTab } from "./components/TournamentTab";
import { LeaderboardTab } from "./components/LeaderboardTab";

type TabKey = "arena" | "submit" | "tournament" | "leaderboard";

export const App: React.FC = () => {
  const [tab, setTab] = useState<TabKey>("arena");
  const [spec, setSpec] = useState<ApiSpec | null>(null);
  const [strategies, setStrategies] = useState<StrategyRecord[]>([]);
  const [matches, setMatches] = useState<MatchSummary[]>([]);
  const [tournaments, setTournaments] = useState<TournamentSummary[]>([]);
  const [standings, setStandings] = useState<RatingEntry[]>([]);
  const [matrix, setMatrix] = useState<Record<string, Record<string, HeadToHeadCell>>>({});
  const [totalMatches, setTotalMatches] = useState(0);
  const [activeReplay, setActiveReplay] = useState<MatchReplay | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const refreshAll = useCallback(async () => {
    try {
      const [sp, st, ms, ts, lb] = await Promise.all([
        api.getSpec(),
        api.listStrategies(),
        api.listMatches(30),
        api.listTournaments(),
        api.getLeaderboard()
      ]);
      setSpec(sp);
      setStrategies(st.strategies);
      setMatches(ms.matches);
      setTournaments(ts.tournaments);
      setStandings(lb.standings);
      setMatrix(lb.matrix);
      setTotalMatches(lb.totalMatches);
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    refreshAll();
  }, [refreshAll]);

  const handleWatchMatch = async (matchId: string) => {
    try {
      const res = await api.getMatch(matchId);
      setActiveReplay(res.replay);
      setTab("arena");
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark">TA</div>
          <div>
            <h1>Tank Arena</h1>
            <p>2D Ricochet Maze · Unified AI Strategy Submission, Validation & Competition</p>
          </div>
        </div>

        <nav className="nav-tabs">
          <button className={`nav-btn ${tab === "arena" ? "active" : ""}`} onClick={() => setTab("arena")}>
            Arena & Replay
          </button>
          <button className={`nav-btn ${tab === "submit" ? "active" : ""}`} onClick={() => setTab("submit")}>
            Submit & Validate
          </button>
          <button
            className={`nav-btn ${tab === "tournament" ? "active" : ""}`}
            onClick={() => setTab("tournament")}
          >
            Tournaments
          </button>
          <button
            className={`nav-btn ${tab === "leaderboard" ? "active" : ""}`}
            onClick={() => setTab("leaderboard")}
          >
            Leaderboard
          </button>
        </nav>
      </header>

      {loadError && <div className="alert alert-err">API Error: {loadError}</div>}

      {tab === "arena" && (
        <ArenaTab
          strategies={strategies}
          matches={matches}
          activeReplay={activeReplay}
          onSelectReplay={setActiveReplay}
          onMatchCreated={refreshAll}
        />
      )}

      {tab === "submit" && (
        <SubmitTab spec={spec} strategies={strategies} onStrategiesChanged={refreshAll} />
      )}

      {tab === "tournament" && (
        <TournamentTab
          strategies={strategies}
          tournaments={tournaments}
          onTournamentCreated={refreshAll}
          onWatchMatch={handleWatchMatch}
        />
      )}

      {tab === "leaderboard" && (
        <LeaderboardTab
          standings={standings}
          matrix={matrix}
          totalMatches={totalMatches}
          onRefresh={refreshAll}
        />
      )}
    </div>
  );
};
