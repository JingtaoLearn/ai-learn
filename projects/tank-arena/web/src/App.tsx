import React, { useCallback, useEffect, useRef, useState } from "react";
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
import { ENV_ID_PUBLIC, GAME_VARIANT_LIST, getGameVariantMeta } from "../../src/shared/variants";
import { api, type ApiSpec } from "./api";
import {
  envGamePath,
  navigateTo,
  parseRoute,
  replaceTo,
  tabToSegment,
  type AppRoute
} from "./router";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { ArenaTab } from "./components/ArenaTab";
import { SubmitTab } from "./components/SubmitTab";
import { TournamentTab } from "./components/TournamentTab";
import { LeaderboardTab } from "./components/LeaderboardTab";
import { PromptsTab } from "./components/PromptsTab";
import { EvalTab } from "./components/EvalTab";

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
  const [replayError, setReplayError] = useState<string | null>(null);
  const [replayRetryNonce, setReplayRetryNonce] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);

  const prevScopeRef = useRef<string>(`${route.envId}:${route.variant}`);
  const refreshSeqRef = useRef(0);
  const matchCacheRef = useRef<Map<string, { summary: MatchSummary; replay: MatchReplay }>>(new Map());

  useEffect(() => {
    const onPop = () => setRoute(parseRoute(window.location.pathname, window.location.search));
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  const envId = route.envId;
  const variant = route.variant;
  const variantMeta = getGameVariantMeta(variant);
  const isPrivateEnv = envId !== ENV_ID_PUBLIC;

  // Auto-canonicalize legacy paths to canonical `/env/:envId/games/:variant/...` (or `/env/:envId/eval`)
  useEffect(() => {
    if (!route.isLegacyPath) return;
    if (route.matchId || route.tournamentId) return;
    let target = envGamePath(route.envId, route.variant, tabToSegment(route.tab));
    const q = new URLSearchParams();
    if (route.strategyId) q.set("strategy", route.strategyId);
    if (route.promptVersion) q.set("promptVersion", route.promptVersion);
    if (route.round && route.round !== "all") q.set("round", route.round);
    const qs = q.toString();
    if (qs) target += `?${qs}`;
    replaceTo(target);
  }, [route]);

  // Wipe scope-bound collections immediately on envId or variant change
  useEffect(() => {
    const scopeKey = `${envId}:${variant}`;
    if (prevScopeRef.current === scopeKey) return;
    prevScopeRef.current = scopeKey;
    setSpec(null);
    setPrompts([]);
    setStrategies([]);
    setMatches([]);
    setTournaments([]);
    setStandings([]);
    setMatrix({});
    setTotalMatches(0);
    setAvailablePromptVersions([]);
    if (!route.matchId) {
      setActiveMatchId(null);
      setActiveReplay(null);
      setReplayError(null);
    }
  }, [envId, variant, route.matchId]);

  const refreshAll = useCallback(async () => {
    const seq = ++refreshSeqRef.current;
    try {
      const [sp, pr, st, ms, ts, lb, cs] = await Promise.all([
        api.getSpec(variant, undefined, envId),
        api.listPrompts(variant, undefined, undefined, envId),
        api.listStrategies({ envId, variant }),
        api.listMatches(30, variant, undefined, envId),
        api.listTournaments(variant, undefined, envId),
        api.getLeaderboard(variant, route.promptVersion, route.round, undefined, envId),
        api.getComputeStatus()
      ]);
      if (seq !== refreshSeqRef.current) return;
      setSpec(sp);
      setPrompts(pr.prompts);
      setActivePromptVersion(pr.activeInitialVersion || pr.activeVersion);
      setActiveIterateVersion(pr.activeIterateVersion || "");
      setLlmsTxtUrl(pr.llmsTxtUrl);
      setLlmsIterateTxtUrl(pr.llmsIterateTxtUrl || variantMeta.llmsIteratePath);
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
      if (seq !== refreshSeqRef.current) return;
      setLoadError(err instanceof Error ? err.message : String(err));
    }
  }, [envId, variant, variantMeta.llmsIteratePath, route.promptVersion, route.round]);

  useEffect(() => {
    if (route.tab === "eval") return;
    refreshAll();
  }, [refreshAll, route.tab]);

  // Bulletproof Watch Replay Loader scoped to envId
  useEffect(() => {
    const targetMatchId = route.matchId;
    if (!targetMatchId) {
      setLoadingReplay(false);
      setReplayError(null);
      return;
    }

    const cacheKey = `${envId}:${targetMatchId}`;
    const cached = matchCacheRef.current.get(cacheKey);
    if (cached) {
      setActiveMatchId(cached.summary.id);
      setActiveReplay(cached.replay);
      setLoadingReplay(false);
      setReplayError(null);
      const canonical = envGamePath(cached.summary.envId, cached.summary.gameVariant, `matches/${cached.summary.id}`);
      if (window.location.pathname !== canonical) replaceTo(canonical);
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
        if (ac.signal.aborted) return;
        if (matchCacheRef.current.size >= 12) {
          const oldest = matchCacheRef.current.keys().next().value;
          if (oldest) matchCacheRef.current.delete(oldest);
        }
        matchCacheRef.current.set(`${res.summary.envId}:${res.summary.id}`, res);
        setActiveMatchId(res.summary.id);
        setActiveReplay(res.replay);
        setLoadingReplay(false);
        setReplayError(null);

        const canonical = envGamePath(res.summary.envId, res.summary.gameVariant, `matches/${res.summary.id}`);
        if (window.location.pathname !== canonical) {
          replaceTo(canonical);
        }
      })
      .catch((err) => {
        if (ac.signal.aborted) return;
        setLoadingReplay(false);
        setReplayError(err instanceof Error ? err.message : String(err));
      });

    return () => {
      ac.abort();
    };
  }, [envId, route.matchId, replayRetryNonce]);

  const handleNavClick = (subPath: string) => (e: React.MouseEvent<HTMLAnchorElement>) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    navigateTo(envGamePath(envId, variant, subPath));
  };

  const handleSwitchVariant = (nextVariant: GameVariant) => {
    if (nextVariant === variant) return;
    if (route.consoleToken) {
      navigateTo(`/console/${route.consoleToken}?variant=${nextVariant}`);
      return;
    }
    if (route.tab === "eval" && isPrivateEnv) {
      navigateTo(`/env/${envId}/eval?variant=${nextVariant}`);
      return;
    }
    const nextSeg = route.tab === "eval" ? "arena" : tabToSegment(route.tab);
    navigateTo(envGamePath(envId, nextVariant, nextSeg));
  };

  const isConsoleMode = Boolean(route.consoleToken);

  return (
    <div className="app-shell">
      <header className="topbar">
        <a
          href={isConsoleMode ? `/console/${route.consoleToken}` : envGamePath(envId, variant, "arena")}
          className="brand"
          style={{ textDecoration: "none", color: "inherit" }}
          onClick={(e) => {
            if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
            e.preventDefault();
            navigateTo(isConsoleMode ? `/console/${route.consoleToken}` : envGamePath(envId, variant, "arena"));
          }}
        >
          <div className="brand-mark">{isConsoleMode ? "AE" : variantMeta.shortMark}</div>
          <div>
            <h1>
              Tank Arena{" "}
              {isConsoleMode ? (
                <span className="badge badge-blue mono">Private Console</span>
              ) : isPrivateEnv ? (
                <span className="badge badge-amber mono" title={`Isolated Private Environment: ${envId}`}>
                  ENV {envId.slice(0, 8)}
                </span>
              ) : (
                <span className="badge badge-neutral mono">public</span>
              )}
            </h1>
            <p>
              {isConsoleMode
                ? "Private 64-Hex Auto Eval Console · Launch & Track Multi-Round AI Benchmarks"
                : variantMeta.tagline}
            </p>
          </div>
        </a>

        <div className="row" style={{ gap: 6, flexWrap: "wrap", alignItems: "center" }}>
          {!isConsoleMode && (
            <div
              role="tablist"
              aria-label="Game Variant Switcher"
              style={{
                display: "inline-flex",
                padding: 3,
                borderRadius: 10,
                background: "var(--surface-2, rgba(255,255,255,0.06))",
                border: "1px solid var(--border)",
                gap: 4
              }}
            >
              {GAME_VARIANT_LIST.map((gv) => (
                <button
                  key={gv.id}
                  role="tab"
                  aria-selected={variant === gv.id}
                  className={`btn btn-sm ${variant === gv.id ? "btn-primary" : ""}`}
                  onClick={() => handleSwitchVariant(gv.id)}
                >
                  {gv.label}
                </button>
              ))}
            </div>
          )}

          <nav className="nav-tabs">
            {isConsoleMode ? (
              <>
                <a
                  href={`/console/${route.consoleToken}`}
                  className="nav-btn active"
                  onClick={(e) => e.preventDefault()}
                >
                  Auto Eval Console
                </a>
                <a
                  href={envGamePath(ENV_ID_PUBLIC, "tactical-fog", "arena")}
                  className="nav-btn"
                  onClick={(e) => {
                    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                    e.preventDefault();
                    navigateTo(envGamePath(ENV_ID_PUBLIC, "tactical-fog", "arena"));
                  }}
                >
                  Public Arena →
                </a>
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
        </div>
      </header>

      {isPrivateEnv && (
        <div className="alert alert-info row" style={{ justifyContent: "space-between", marginBottom: 12 }}>
          <span>
            <strong>Isolated Blind Environment</strong> (<code className="mono">{envId.slice(0, 12)}…</code>) — Strategies,
            tournaments, prompts, and ratings here are 100% isolated from <code>public</code>.
          </span>
          <div className="row" style={{ gap: 6 }}>
            <button className="btn btn-sm" onClick={() => navigateTo(`/env/${envId}/eval`)}>
              Experiment Progress
            </button>
            <button className="btn btn-sm" onClick={() => navigateTo(envGamePath(ENV_ID_PUBLIC, variant, "arena"))}>
              Switch to Public
            </button>
          </div>
        </div>
      )}

      {loadError && <div className="alert alert-err">API Error: {loadError}</div>}

      <ErrorBoundary key={`${envId}:${variant}`}>
        {route.tab === "eval" && (
          <EvalTab envId={envId} variant={variant} consoleToken={route.consoleToken} />
        )}

        {route.tab === "arena" && (
          <ArenaTab
            variant={variant}
            strategies={strategies}
            matches={matches}
            activeMatchId={activeMatchId}
            activeReplay={activeReplay}
            loadingReplay={loadingReplay}
            replayError={replayError}
            onRetryReplay={() => setReplayRetryNonce((n) => n + 1)}
            onSelectReplay={(summary, rep) => {
              matchCacheRef.current.set(`${summary.envId}:${summary.id}`, { summary, replay: rep });
              setActiveMatchId(summary.id);
              setActiveReplay(rep);
              setReplayError(null);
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
            variant={variant}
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
              navigateTo(envGamePath(envId, variant, qs ? `leaderboard?${qs}` : "leaderboard"));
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
