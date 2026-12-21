import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type {
  ComputeStatusResponse,
  GameVariant,
  HeadToHeadCell,
  LeaderboardScope,
  MatchReplay,
  MatchSummary,
  RatingEntry,
  StrategyRecord,
  TournamentSummary
} from "../../src/shared/types";
import { ENV_ID_PUBLIC, getGameVariantMeta } from "../../src/shared/variants";
import { api, envPrefix, type ApiSpec } from "./api";
import {
  envGamePath,
  experimentEvalPath,
  hubPath,
  navigateTo,
  parseRoute,
  replaceTo,
  tabToSegment,
  type AppRoute
} from "./router";
import { clearRememberedConsoleToken, saveRecentLink } from "./storage";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { HomeHub } from "./components/HomeHub";
import { AutoEvalIcon, GameVariantIcon } from "./components/Icons";
import { ArenaTab } from "./components/ArenaTab";
import { REPLAY_PAGE_SIZE } from "./matchFilters";
import { SubmitTab } from "./components/SubmitTab";
import { TournamentTab } from "./components/TournamentTab";
import { LeaderboardTab } from "./components/LeaderboardTab";
import { PromptsTab } from "./components/PromptsTab";
import { EvalTab } from "./components/EvalTab";

export const App: React.FC = () => {
  const [route, setRoute] = useState<AppRoute>(() =>
    parseRoute(window.location.pathname, window.location.search)
  );
  const latestRoute = useRef(route);
  const isCurrent = useCallback(() => latestRoute.current === route, [route]);

  useLayoutEffect(() => {
    const onPop = () => {
      latestRoute.current = parseRoute(window.location.pathname, window.location.search);
      setRoute(latestRoute.current);
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  if (route.tab === "hub") {
    return (
      <ErrorBoundary>
        <HomeHub key={route.envId} initialEnvId={route.envId} />
      </ErrorBoundary>
    );
  }

  // Remount the data owner, not just the tabs: even their first render must be scope-local.
  const scope = `${route.envId}:${route.variant}:${route.consoleToken || ""}`;
  return <ScopedApp key={scope} route={route} isCurrent={isCurrent} />;
};

const ScopedApp: React.FC<{ route: AppRoute; isCurrent: () => boolean }> = ({ route, isCurrent }) => {
  const [spec, setSpec] = useState<ApiSpec | null>(null);
  const [guide, setGuide] = useState<Awaited<ReturnType<typeof api.listPrompts>> | null>(null);
  const [strategies, setStrategies] = useState<StrategyRecord[]>([]);
  const [matches, setMatches] = useState<MatchSummary[]>([]);
  const [tournaments, setTournaments] = useState<TournamentSummary[]>([]);
  const [computeStatus, setComputeStatus] = useState<ComputeStatusResponse | null>(null);
  const [standings, setStandings] = useState<RatingEntry[]>([]);
  const [matrix, setMatrix] = useState<Record<string, Record<string, HeadToHeadCell>>>({});
  const [totalMatches, setTotalMatches] = useState(0);
  const [availablePromptVersions, setAvailablePromptVersions] = useState<string[]>([]);
  const [leaderboardScope, setLeaderboardScope] =
    useState<{ scope: LeaderboardScope; scopes: LeaderboardScope[]; minRankedGames: number } | null>(null);
  const [activeMatchId, setActiveMatchId] = useState<string | null>(null);
  const [activeReplay, setActiveReplay] = useState<MatchReplay | null>(null);
  const [loadingReplay, setLoadingReplay] = useState(false);
  const [replayError, setReplayError] = useState<string | null>(null);
  const [replayRetryNonce, setReplayRetryNonce] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [refreshNonce, setRefreshNonce] = useState(0);
  const refreshAll = useCallback(() => {
    if (isCurrent()) setRefreshNonce((n) => n + 1);
  }, [isCurrent]);
  const matchCacheRef = useRef<Map<string, { summary: MatchSummary; replay: MatchReplay }>>(new Map());

  const envId = route.envId;
  const variant = route.variant;
  const variantMeta = getGameVariantMeta(variant);
  const isPrivateEnv = envId !== ENV_ID_PUBLIC;
  const guidePath = `${envPrefix(envId)}/games/${variant}`;

  // Auto-canonicalize legacy paths to canonical `/env/:envId/games/:variant/...` (or `/env/:envId/eval`)
  useEffect(() => {
    if (!route.isLegacyPath || !isCurrent()) return;
    if (route.matchId || route.tournamentId) return;
    let target = envGamePath(route.envId, route.variant, tabToSegment(route.tab));
    const q = new URLSearchParams();
    if (route.strategyId) q.set("strategy", route.strategyId);
    if (route.promptVersion) q.set("promptVersion", route.promptVersion);
    if (route.round && route.round !== "all") q.set("round", route.round);
    if (route.games) q.set("games", route.games);
    const qs = q.toString();
    if (qs) target += `?${qs}`;
    replaceTo(target);
  }, [route, isCurrent]);

  // Callbacks only request a refresh. The current view owns its filters and requests.
  useEffect(() => {
    if (route.tab === "eval") return;
    const ac = new AbortController();
    const { signal } = ac;
    Promise.all([
      api.getSpec(variant, signal, envId),
      api.listPrompts(variant, undefined, signal, envId),
      api.listStrategies({ envId, variant }, signal),
      api.listMatches(REPLAY_PAGE_SIZE, variant, signal, envId),
      api.listTournaments(variant, signal, envId),
      api.getLeaderboard(variant, route.promptVersion, route.round, signal, envId, route.games),
      api.getComputeStatus(signal)
    ]).then(([sp, pr, st, ms, ts, lb, cs]) => {
      if (signal.aborted) return;
      if (sp.envId !== envId || pr.envId !== envId || sp.gameVariant !== variant || pr.gameVariant !== variant) {
        throw new Error("Guide does not match the current environment and game.");
      }
      setSpec(sp);
      setGuide(pr);
      setStrategies(st.strategies);
      setMatches(ms.matches);
      setTournaments(ts.tournaments);
      setStandings(lb.standings);
      setMatrix(lb.matrix);
      setTotalMatches(lb.totalMatches);
      setAvailablePromptVersions(lb.availablePromptVersions);
      setLeaderboardScope({ scope: lb.scope, scopes: lb.scopes, minRankedGames: lb.minRankedGames });
      setComputeStatus(cs);
      setLoadError(null);
    }).catch((err) => {
      if (!signal.aborted) setLoadError(err instanceof Error ? err.message : String(err));
    });
    return () => ac.abort();
  }, [envId, variant, route.promptVersion, route.round, route.games, route.tab, refreshNonce]);

  const selectReplay = useCallback((summary: MatchSummary, replay: MatchReplay) => {
    const cache = matchCacheRef.current;
    cache.set(summary.id, { summary, replay });
    if (cache.size > 12) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    setActiveMatchId(summary.id);
    setActiveReplay(replay);
    setLoadingReplay(false);
    setReplayError(null);
  }, []);

  useEffect(() => {
    const targetMatchId = route.matchId;
    if (!targetMatchId) {
      setLoadingReplay(false);
      setReplayError(null);
      return;
    }

    const cached = matchCacheRef.current.get(targetMatchId);
    if (cached) {
      selectReplay(cached.summary, cached.replay);
      const canonical = envGamePath(cached.summary.envId, cached.summary.gameVariant, `matches/${cached.summary.id}`);
      if (isCurrent() && window.location.pathname !== canonical) replaceTo(canonical);
      return;
    }

    const ac = new AbortController();
    setActiveMatchId(targetMatchId);
    setActiveReplay(null);
    setLoadingReplay(true);
    setReplayError(null);

    api
      .getMatch(targetMatchId, ac.signal, envId)
      .then((res) => {
        if (ac.signal.aborted || !isCurrent()) return;
        const canonical = envGamePath(res.summary.envId, res.summary.gameVariant, `matches/${res.summary.id}`);
        if (window.location.pathname !== canonical) replaceTo(canonical);
        if (res.summary.envId === envId && res.summary.gameVariant === variant) selectReplay(res.summary, res.replay);
      })
      .catch((err) => {
        if (ac.signal.aborted || !isCurrent()) return;
        setLoadingReplay(false);
        setReplayError(err instanceof Error ? err.message : String(err));
      });

    return () => {
      ac.abort();
    };
  }, [envId, variant, route.matchId, replayRetryNonce, isCurrent, selectReplay]);

  // Remember visited private environments locally so the Hub can offer 1-click re-entry
  useEffect(() => {
    if (!isPrivateEnv) return;
    saveRecentLink({
      envId,
      name: `ENV ${envId.slice(0, 8)}`,
      // On the dashboard the experiment record, saved by EvalTab, owns the game.
      gameVariant: route.tab === "eval" ? undefined : variant,
      createdAt: new Date().toISOString()
    });
  }, [envId, isPrivateEnv, variant, route.tab]);

  // Header, breadcrumb and nav follow the loaded experiment's game, whatever the entry URL said.
  const followExperiment = useCallback((experimentVariant: GameVariant) => {
    const target = experimentEvalPath(route, experimentVariant);
    if (target && isCurrent()) replaceTo(target);
  }, [route, isCurrent]);

  const handleNavClick = (subPath: string) => (e: React.MouseEvent<HTMLAnchorElement>) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    navigateTo(envGamePath(envId, variant, subPath));
  };

  const handleLinkClick = (targetUrl: string) => (e: React.MouseEvent<HTMLAnchorElement>) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    navigateTo(targetUrl);
  };

  const isConsoleMode = Boolean(route.consoleToken);
  const switchingReplay = Boolean(route.matchId && route.matchId !== activeMatchId);

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-identity">
          <div className="scope-crumb" aria-label="Scope Breadcrumb">
            <a href="/" className="scope-crumb-hub" onClick={handleLinkClick("/")}>
              ← Hub
            </a>
            {!isConsoleMode && (
              <>
                <span className="scope-crumb-sep">/</span>
                <a
                  href={hubPath(envId)}
                  className="scope-crumb-env mono"
                  title={isPrivateEnv ? `Isolated Private Environment: ${envId}` : "Public Environment"}
                  onClick={handleLinkClick(hubPath(envId))}
                >
                  {isPrivateEnv ? `env:${envId.slice(0, 8)}` : "public"}
                </a>
                <span className="scope-crumb-sep">/</span>
                <span className="scope-crumb-current mono">
                  {route.tab === "eval" ? "eval" : variant}
                </span>
              </>
            )}
          </div>

          <a
            href={isConsoleMode ? `/console/${route.consoleToken}` : envGamePath(envId, variant, "arena")}
            className="brand"
            style={{ textDecoration: "none", color: "inherit" }}
            onClick={handleLinkClick(
              isConsoleMode ? `/console/${route.consoleToken}` : envGamePath(envId, variant, "arena")
            )}
          >
            <div className={`brand-mark ${!isConsoleMode && variant === "tactical-fog" ? "brand-mark-fog" : ""}`}>
              {isConsoleMode ? <AutoEvalIcon size={20} /> : <GameVariantIcon variant={variant} size={20} />}
            </div>
            <div>
              <h1>
                {isConsoleMode ? "Auto Eval Console" : variantMeta.label}
                {isConsoleMode && (
                  <>
                    {" "}
                    <span className="badge badge-blue mono">Private Console</span>
                  </>
                )}
                {!isConsoleMode && isPrivateEnv && (
                  <>
                    {" "}
                    <span className="badge badge-amber mono" title={`Isolated Private Environment: ${envId}`}>
                      ENV {envId.slice(0, 8)}
                    </span>
                  </>
                )}
              </h1>
              <p>
                {isConsoleMode
                  ? "Private 64-Hex Auto Eval Console · Launch & Track Multi-Round AI Benchmarks"
                  : variantMeta.tagline}
              </p>
            </div>
          </a>
        </div>

        <nav className="nav-tabs" aria-label="Scope Navigation">
          {isConsoleMode ? (
            <>
              <a
                href={`/console/${route.consoleToken}`}
                className="nav-btn active"
                onClick={(e) => e.preventDefault()}
              >
                Auto Eval Console
              </a>
              <a href="/" className="nav-btn" onClick={handleLinkClick("/")}>
                Platform Hub →
              </a>
              <button
                type="button"
                className="nav-btn"
                title="Forget saved console token on this browser and return to Hub"
                onClick={() => {
                  clearRememberedConsoleToken();
                  navigateTo("/");
                }}
              >
                Lock
              </button>
            </>
          ) : (
            <>
              <a
                href={envGamePath(envId, variant, "arena")}
                className={`nav-btn ${route.tab === "arena" ? "active" : ""}`}
                onClick={handleNavClick("arena")}
              >
                Arena &amp; Replay
              </a>
              <a
                href={envGamePath(envId, variant, "submit")}
                className={`nav-btn ${route.tab === "submit" ? "active" : ""}`}
                onClick={handleNavClick("submit")}
              >
                Submit &amp; Validate
              </a>
              <a
                href={envGamePath(envId, variant, "tournaments")}
                className={`nav-btn ${route.tab === "tournament" ? "active" : ""}`}
                onClick={handleNavClick("tournaments")}
              >
                Tournaments
              </a>
              <a
                href={envGamePath(envId, variant, "leaderboard")}
                className={`nav-btn ${route.tab === "leaderboard" ? "active" : ""}`}
                onClick={handleNavClick("leaderboard")}
              >
                Leaderboard
              </a>
              <a
                href={envGamePath(envId, variant, "prompts")}
                className={`nav-btn ${route.tab === "prompts" ? "active" : ""}`}
                onClick={handleNavClick("prompts")}
              >
                Prompts &amp; API
              </a>
              {isPrivateEnv && (
                <a
                  href={envGamePath(envId, variant, "eval")}
                  className={`nav-btn ${route.tab === "eval" ? "active" : ""}`}
                  onClick={handleNavClick("eval")}
                >
                  Auto Eval
                </a>
              )}
            </>
          )}
        </nav>
      </header>

      {isPrivateEnv && (
        <div className="alert alert-info row" style={{ justifyContent: "space-between", marginBottom: 12 }}>
          <span>
            <strong>Isolated Blind Environment</strong> (<code className="mono">{envId.slice(0, 12)}…</code>) — Strategies,
            tournaments, prompts, and ratings here are 100% isolated from <code>public</code>.
          </span>
          <div className="row" style={{ gap: 6 }}>
            <button className="btn btn-sm" onClick={() => navigateTo(envGamePath(envId, variant, "eval"))}>
              Experiment Progress
            </button>
            <button className="btn btn-sm" onClick={() => navigateTo(hubPath(envId))}>
              Change Scope
            </button>
          </div>
        </div>
      )}

      {route.tab !== "eval" && loadError && <div className="alert alert-err">API Error: {loadError}</div>}

      <ErrorBoundary>
        {route.tab === "eval" && (
          <EvalTab
            envId={envId}
            variant={variant}
            consoleToken={route.consoleToken}
            isCurrent={isCurrent}
            onExperimentVariant={followExperiment}
          />
        )}

        {route.tab === "arena" && (
          <ArenaTab
            key={`${envId}:${variant}`}
            variant={variant}
            isCurrent={isCurrent}
            strategies={strategies}
            matches={matches}
            activeMatchId={route.matchId ?? activeMatchId}
            activeReplay={switchingReplay ? null : activeReplay}
            loadingReplay={switchingReplay || loadingReplay}
            replayError={replayError}
            onRetryReplay={() => setReplayRetryNonce((n) => n + 1)}
            onSelectReplay={selectReplay}
            onMatchCreated={refreshAll}
            onLoadOlder={(before) => api.listMatches(REPLAY_PAGE_SIZE, variant, undefined, envId, before).then((r) => r.matches)}
          />
        )}

        {route.tab === "submit" && (
          <SubmitTab
            isCurrent={isCurrent}
            variant={variant}
            spec={spec}
            prompts={guide?.prompts ?? []}
            strategies={strategies}
            tournaments={tournaments}
            initialStrategyId={route.strategyId}
            onStrategiesChanged={refreshAll}
          />
        )}

        {route.tab === "tournament" && (
          <TournamentTab
            variant={variant}
            isCurrent={isCurrent}
            strategies={strategies}
            tournaments={tournaments}
            computeStatus={computeStatus}
            maxStrategies={spec?.tournamentLimits?.maxStrategies}
            initialTournamentId={route.tournamentId}
            onTournamentCreated={refreshAll}
          />
        )}

        {route.tab === "leaderboard" && (
          <LeaderboardTab
            variant={variant}
            standings={standings}
            strategies={strategies}
            matrix={matrix}
            totalMatches={totalMatches}
            selectedPromptVersion={route.promptVersion || ""}
            selectedRound={route.round || "all"}
            availablePromptVersions={availablePromptVersions}
            scope={leaderboardScope}
            evalPath={envGamePath(envId, variant, "eval")}
            onChangeFilter={(pv, round, games) => {
              const q = new URLSearchParams();
              if (pv) q.set("promptVersion", pv);
              if (round && round !== "all") q.set("round", round);
              if (games) q.set("games", games);
              const qs = q.toString();
              navigateTo(envGamePath(envId, variant, qs ? `leaderboard?${qs}` : "leaderboard"));
            }}
            onRefresh={refreshAll}
          />
        )}

        {route.tab === "prompts" && (
          <PromptsTab
            variant={variant}
            prompts={guide?.prompts ?? []}
            strategies={strategies}
            tournaments={tournaments}
            activeInitialVersion={guide?.activeInitialVersion || guide?.activeVersion || ""}
            activeIterateVersion={guide?.activeIterateVersion || ""}
            llmsTxtUrl={guide?.llmsTxtUrl || `${guidePath}/llms.txt`}
            llmsIterateTxtUrl={guide?.llmsIterateTxtUrl || `${guidePath}/llms-iterate.txt`}
            bootstrapPrompt={guide?.bootstrapPrompt || ""}
            onPromptsChanged={refreshAll}
          />
        )}
      </ErrorBoundary>
    </div>
  );
};
