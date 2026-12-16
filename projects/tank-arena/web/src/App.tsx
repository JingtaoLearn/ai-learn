import React, { useCallback, useEffect, useState } from "react";
import type {
  ComputeStatusResponse,
  GameVariant,
  HeadToHeadCell,
  MatchReplay,
  MatchSummary,
  PromptRecord,
  RatingEntry,
  StrategyRecord,
  TournamentSummary
} from "../../src/shared/types";
import { api, type ApiSpec } from "./api";
import { navigateTo, parseRoute, withVariant, type AppRoute } from "./router";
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

  const variant = route.variant;

  const refreshAll = useCallback(async () => {
    try {
      const [sp, pr, st, ms, ts, lb, cs] = await Promise.all([
        api.getSpec(variant),
        api.listPrompts(variant),
        api.listStrategies({ variant }),
        api.listMatches(30, variant),
        api.listTournaments(variant),
        api.getLeaderboard(variant, route.promptVersion, route.round),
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
  }, [variant, route.promptVersion, route.round]);

  useEffect(() => {
    refreshAll();
  }, [refreshAll]);

  // Load match automatically when visiting /matches/:id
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
    navigateTo(withVariant(url, variant));
  };

  const handleSwitchVariant = (nextVariant: GameVariant) => {
    if (nextVariant === variant) return;
    setActiveMatchId(null);
    setActiveReplay(null);
    const targetPath = route.tab === "arena" ? "/arena" : route.path;
    navigateTo(withVariant(targetPath, nextVariant));
  };

  return (
    <div className="app-shell">
      <header className="topbar">
        <a
          href={withVariant("/", variant)}
          className="brand"
          style={{ textDecoration: "none", color: "inherit" }}
          onClick={handleNavClick("/")}
        >
          <div className="brand-mark">{variant === "tactical-fog" ? "TF" : "TA"}</div>
          <div>
            <h1>Tank Arena</h1>
            <p>
              {variant === "tactical-fog"
                ? "Tactical Fog 2v2 · Unknown Map, Finite Ammo, Armor, Bushes, Wreck Smoke & Ramming"
                : "2D Ricochet Maze · Agent-Native Strategy Validation, Sparring & Competition"}
            </p>
          </div>
        </a>

        <div className="row" style={{ gap: 6, flexWrap: "wrap", alignItems: "center" }}>
          <div
            style={{
              display: "inline-flex",
              padding: 3,
              borderRadius: 10,
              background: "var(--surface-2, rgba(255,255,255,0.06))",
              border: "1px solid var(--border)",
              gap: 4
            }}
          >
            <button
              className={`btn btn-sm ${variant === "classic" ? "btn-primary" : ""}`}
              onClick={() => handleSwitchVariant("classic")}
            >
              Classic Ricochet
            </button>
            <button
              className={`btn btn-sm ${variant === "tactical-fog" ? "btn-primary" : ""}`}
              onClick={() => handleSwitchVariant("tactical-fog")}
            >
              Tactical Fog 2v2
            </button>
          </div>

          <nav className="nav-tabs">
            <a
              href={withVariant("/arena", variant)}
              className={`nav-btn ${route.tab === "arena" ? "active" : ""}`}
              onClick={handleNavClick("/arena")}
            >
              Arena &amp; Replay
            </a>
            <a
              href={withVariant("/submit", variant)}
              className={`nav-btn ${route.tab === "submit" ? "active" : ""}`}
              onClick={handleNavClick("/submit")}
            >
              Submit &amp; Validate
            </a>
            <a
              href={withVariant("/tournaments", variant)}
              className={`nav-btn ${route.tab === "tournament" ? "active" : ""}`}
              onClick={handleNavClick("/tournaments")}
            >
              Tournaments
            </a>
            <a
              href={withVariant("/leaderboard", variant)}
              className={`nav-btn ${route.tab === "leaderboard" ? "active" : ""}`}
              onClick={handleNavClick("/leaderboard")}
            >
              Leaderboard
            </a>
            <a
              href={withVariant("/prompts", variant)}
              className={`nav-btn ${route.tab === "prompts" ? "active" : ""}`}
              onClick={handleNavClick("/prompts")}
            >
              Prompts &amp; API
            </a>
          </nav>
        </div>
      </header>

      {loadError && <div className="alert alert-err">API Error: {loadError}</div>}

      <ErrorBoundary>
        {route.tab === "arena" && (
          <ArenaTab
            variant={variant}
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
            variant={variant}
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
            variant={variant}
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
              if (variant === "tactical-fog") q.set("variant", "tactical-fog");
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
            variant={variant}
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
