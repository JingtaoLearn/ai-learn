import React, { useCallback, useEffect, useState } from "react";
import type {
  ComputeStatusResponse,
  HeadToHeadCell,
  MatchReplay,
  MatchSummary,
  PromptRecord,
  RatingEntry,
  StrategyRecord,
  TournamentSummary
} from "../../src/shared/types";
import { api, type ApiSpec } from "./api";
import { navigateTo, parseRoute, type AppRoute } from "./router";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { ArenaTab } from "./components/ArenaTab";
import { SubmitTab } from "./components/SubmitTab";
import { TournamentTab } from "./components/TournamentTab";
import { LeaderboardTab } from "./components/LeaderboardTab";
import { PromptsTab } from "./components/PromptsTab";

export const App: React.FC = () => {
  const [route, setRoute] = useState<AppRoute>(() =>
    parseRoute(window.location.pathname, window.location.search)
  );
  const [spec, setSpec] = useState<ApiSpec | null>(null);
  const [prompts, setPrompts] = useState<PromptRecord[]>([]);
  const [activePromptVersion, setActivePromptVersion] = useState("");
  const [activeIterateVersion, setActiveIterateVersion] = useState("");
  const [llmsTxtUrl, setLlmsTxtUrl] = useState("/llms.txt");
  const [llmsIterateTxtUrl, setLlmsIterateTxtUrl] = useState("/llms-iterate.txt");
  const [bootstrapPrompt, setBootstrapPrompt] = useState("");
  const [strategies, setStrategies] = useState<StrategyRecord[]>([]);
  const [matches, setMatches] = useState<MatchSummary[]>([]);
  const [tournaments, setTournaments] = useState<TournamentSummary[]>([]);
  const [computeStatus, setComputeStatus] = useState<ComputeStatusResponse | null>(null);
  const [standings, setStandings] = useState<RatingEntry[]>([]);
  const [matrix, setMatrix] = useState<Record<string, Record<string, HeadToHeadCell>>>({});
  const [totalMatches, setTotalMatches] = useState(0);
  const [availablePromptVersions, setAvailablePromptVersions] = useState<string[]>([]);
  const [activeMatchId, setActiveMatchId] = useState<string | null>(null);
  const [activeReplay, setActiveReplay] = useState<MatchReplay | null>(null);
  const [loadingReplay, setLoadingReplay] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    const onPop = () => setRoute(parseRoute(window.location.pathname, window.location.search));
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  const refreshAll = useCallback(async () => {
    try {
      const [sp, pr, st, ms, ts, lb, cs] = await Promise.all([
        api.getSpec(),
        api.listPrompts(),
        api.listStrategies(),
        api.listMatches(30),
        api.listTournaments(),
        api.getLeaderboard(route.promptVersion, route.round),
        api.getComputeStatus()
      ]);
      setSpec(sp);
      setPrompts(pr.prompts);
      setActivePromptVersion(pr.activeInitialVersion || pr.activeVersion);
      setActiveIterateVersion(pr.activeIterateVersion || "");
      setLlmsTxtUrl(pr.llmsTxtUrl);
      setLlmsIterateTxtUrl(pr.llmsIterateTxtUrl || "/llms-iterate.txt");
      setBootstrapPrompt(pr.bootstrapPrompt);
      setStrategies(st.strategies);
      setMatches(ms.matches);
      setTournaments(ts.tournaments);
      setStandings(lb.standings);
      setMatrix(lb.matrix);
      setTotalMatches(lb.totalMatches);
      setAvailablePromptVersions(lb.availablePromptVersions);
      setComputeStatus(cs);
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    }
  }, [route.promptVersion, route.round]);

  useEffect(() => {
    refreshAll();
  }, [refreshAll]);

  // Load match automatically when visiting /matches/:id (with stale-fetch cancellation)
  useEffect(() => {
    if (!route.matchId) {
      setLoadingReplay(false);
      return;
    }
    if (activeMatchId === route.matchId && activeReplay) {
      setLoadingReplay(false);
      return;
    }
    let cancelled = false;
    setLoadingReplay(true);
    setLoadError(null);

    api
      .getMatch(route.matchId)
      .then((res) => {
        if (cancelled) return;
        setActiveMatchId(res.summary.id);
        setActiveReplay(res.replay);
        setLoadingReplay(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setLoadingReplay(false);
        setLoadError(err instanceof Error ? err.message : String(err));
      });

    return () => {
      cancelled = true;
    };
  }, [route.matchId, activeMatchId, activeReplay]);

  const handleNavClick = (url: string) => (e: React.MouseEvent<HTMLAnchorElement>) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    navigateTo(url);
  };

  return (
    <div className="app-shell">
      <header className="topbar">
        <a href="/" className="brand" style={{ textDecoration: "none", color: "inherit" }} onClick={handleNavClick("/")}>
          <div className="brand-mark">TA</div>
          <div>
            <h1>Tank Arena</h1>
            <p>2D Ricochet Maze · Agent-Native Strategy Validation, Sparring &amp; Competition</p>
          </div>
        </a>

        <nav className="nav-tabs">
          <a href="/arena" className={`nav-btn ${route.tab === "arena" ? "active" : ""}`} onClick={handleNavClick("/arena")}>
            Arena &amp; Replay
          </a>
          <a href="/submit" className={`nav-btn ${route.tab === "submit" ? "active" : ""}`} onClick={handleNavClick("/submit")}>
            Submit &amp; Validate
          </a>
          <a
            href="/tournaments"
            className={`nav-btn ${route.tab === "tournament" ? "active" : ""}`}
            onClick={handleNavClick("/tournaments")}
          >
            Tournaments
          </a>
          <a
            href="/leaderboard"
            className={`nav-btn ${route.tab === "leaderboard" ? "active" : ""}`}
            onClick={handleNavClick("/leaderboard")}
          >
            Leaderboard
          </a>
          <a
            href="/prompts"
            className={`nav-btn ${route.tab === "prompts" ? "active" : ""}`}
            onClick={handleNavClick("/prompts")}
          >
            Prompts &amp; API
          </a>
        </nav>
      </header>

      {loadError && <div className="alert alert-err">API Error: {loadError}</div>}

      <ErrorBoundary>
        {route.tab === "arena" && (
          <ArenaTab
            strategies={strategies}
            matches={matches}
            activeMatchId={activeMatchId}
            activeReplay={activeReplay}
            loadingReplay={loadingReplay}
            onSelectReplay={(id, rep) => {
              setActiveMatchId(id);
              setActiveReplay(rep);
            }}
            onMatchCreated={refreshAll}
          />
        )}

        {route.tab === "submit" && (
          <SubmitTab
            spec={spec}
            prompts={prompts}
            strategies={strategies}
            tournaments={tournaments}
            initialStrategyId={route.strategyId}
            onStrategiesChanged={refreshAll}
          />
        )}

        {route.tab === "tournament" && (
          <TournamentTab
            strategies={strategies}
            tournaments={tournaments}
            computeStatus={computeStatus}
            initialTournamentId={route.tournamentId}
            onTournamentCreated={refreshAll}
          />
        )}

        {route.tab === "leaderboard" && (
          <LeaderboardTab
            standings={standings}
            strategies={strategies}
            matrix={matrix}
            totalMatches={totalMatches}
            selectedPromptVersion={route.promptVersion || ""}
            selectedRound={route.round || "all"}
            availablePromptVersions={availablePromptVersions}
            onChangeFilter={(pv, round) => {
              const q = new URLSearchParams();
              if (pv) q.set("promptVersion", pv);
              if (round && round !== "all") q.set("round", round);
              const qs = q.toString();
              navigateTo(qs ? `/leaderboard?${qs}` : "/leaderboard");
            }}
            onRefresh={refreshAll}
          />
        )}

        {route.tab === "prompts" && (
          <PromptsTab
            prompts={prompts}
            strategies={strategies}
            tournaments={tournaments}
            activeInitialVersion={activePromptVersion}
            activeIterateVersion={activeIterateVersion}
            llmsTxtUrl={llmsTxtUrl}
            llmsIterateTxtUrl={llmsIterateTxtUrl}
            bootstrapPrompt={bootstrapPrompt}
            onPromptsChanged={refreshAll}
          />
        )}
      </ErrorBoundary>
    </div>
  );
};
