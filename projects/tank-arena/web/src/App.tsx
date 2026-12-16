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
import { GAME_VARIANT_LIST, getGameVariantMeta } from "../../src/shared/variants";
import { api, type ApiSpec } from "./api";
import {
  gamePath,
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

  const prevVariantRef = useRef<GameVariant>(route.variant);
  const refreshSeqRef = useRef(0);
  const matchCacheRef = useRef<Map<string, { summary: MatchSummary; replay: MatchReplay }>>(new Map());

  useEffect(() => {
    const onPop = () => setRoute(parseRoute(window.location.pathname, window.location.search));
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  const variant = route.variant;
  const variantMeta = getGameVariantMeta(variant);

  // Auto-canonicalize bare legacy paths (/, /arena, /submit, /tournaments, /leaderboard, /prompts)
  // to clean `/games/:variant/...` paths. Legacy `/matches/:id` and `/tournaments/:id` canonicalize
  // after reading their authoritative gameVariant from the server.
  useEffect(() => {
    if (!route.isLegacyPath) return;
    if (route.matchId || route.tournamentId) return;
    let target = gamePath(route.variant, tabToSegment(route.tab));
    const q = new URLSearchParams();
    if (route.strategyId) q.set("strategy", route.strategyId);
    if (route.promptVersion) q.set("promptVersion", route.promptVersion);
    if (route.round && route.round !== "all") q.set("round", route.round);
    const qs = q.toString();
    if (qs) target += `?${qs}`;
    replaceTo(target);
  }, [route]);

  // Immediately wipe variant-scoped collections on variant change so zero stale cross-variant data flashes
  useEffect(() => {
    if (prevVariantRef.current === variant) return;
    prevVariantRef.current = variant;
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
  }, [variant, route.matchId]);

  const refreshAll = useCallback(async () => {
    const seq = ++refreshSeqRef.current;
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
  }, [variant, variantMeta.llmsIteratePath, route.promptVersion, route.round]);

  useEffect(() => {
    refreshAll();
  }, [refreshAll]);

  // Bulletproof Watch Replay Loader:
  // - Keyed ONLY on [route.matchId, replayRetryNonce] so state updates never cancel in-flight fetches
  // - Aborts stale requests cleanly via AbortController
  // - Auto-canonicalizes URL to match's authoritative gameVariant (/games/:variant/matches/:id)
  useEffect(() => {
    const targetMatchId = route.matchId;
    if (!targetMatchId) {
      setLoadingReplay(false);
      setReplayError(null);
      return;
    }

    const cached = matchCacheRef.current.get(targetMatchId);
    if (cached) {
      setActiveMatchId(cached.summary.id);
      setActiveReplay(cached.replay);
      setLoadingReplay(false);
      setReplayError(null);
      const canonical = gamePath(cached.summary.gameVariant, `matches/${cached.summary.id}`);
      if (window.location.pathname !== canonical) replaceTo(canonical);
      return;
    }

    const ac = new AbortController();
    setActiveMatchId(targetMatchId);
    setActiveReplay(null);
    setLoadingReplay(true);
    setReplayError(null);

    api
      .getMatch(targetMatchId, ac.signal)
      .then((res) => {
        if (ac.signal.aborted) return;
        if (matchCacheRef.current.size >= 12) {
          const oldest = matchCacheRef.current.keys().next().value;
          if (oldest) matchCacheRef.current.delete(oldest);
        }
        matchCacheRef.current.set(res.summary.id, res);
        setActiveMatchId(res.summary.id);
        setActiveReplay(res.replay);
        setLoadingReplay(false);
        setReplayError(null);

        const canonical = gamePath(res.summary.gameVariant, `matches/${res.summary.id}`);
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
  }, [route.matchId, replayRetryNonce]);

  const handleNavClick = (subPath: string) => (e: React.MouseEvent<HTMLAnchorElement>) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    navigateTo(gamePath(variant, subPath));
  };

  const handleSwitchVariant = (nextVariant: GameVariant) => {
    if (nextVariant === variant) return;
    navigateTo(gamePath(nextVariant, tabToSegment(route.tab)));
  };

  return (
    <div className="app-shell">
      <header className="topbar">
        <a
          href={gamePath(variant, "arena")}
          className="brand"
          style={{ textDecoration: "none", color: "inherit" }}
          onClick={handleNavClick("arena")}
        >
          <div className="brand-mark">{variantMeta.shortMark}</div>
          <div>
            <h1>Tank Arena</h1>
            <p>{variantMeta.tagline}</p>
          </div>
        </a>

        <div className="row" style={{ gap: 6, flexWrap: "wrap", alignItems: "center" }}>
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

          <nav className="nav-tabs">
            <a
              href={gamePath(variant, "arena")}
              className={`nav-btn ${route.tab === "arena" ? "active" : ""}`}
              onClick={handleNavClick("arena")}
            >
              Arena &amp; Replay
            </a>
            <a
              href={gamePath(variant, "submit")}
              className={`nav-btn ${route.tab === "submit" ? "active" : ""}`}
              onClick={handleNavClick("submit")}
            >
              Submit &amp; Validate
            </a>
            <a
              href={gamePath(variant, "tournaments")}
              className={`nav-btn ${route.tab === "tournament" ? "active" : ""}`}
              onClick={handleNavClick("tournaments")}
            >
              Tournaments
            </a>
            <a
              href={gamePath(variant, "leaderboard")}
              className={`nav-btn ${route.tab === "leaderboard" ? "active" : ""}`}
              onClick={handleNavClick("leaderboard")}
            >
              Leaderboard
            </a>
            <a
              href={gamePath(variant, "prompts")}
              className={`nav-btn ${route.tab === "prompts" ? "active" : ""}`}
              onClick={handleNavClick("prompts")}
            >
              Prompts &amp; API
            </a>
          </nav>
        </div>
      </header>

      {loadError && <div className="alert alert-err">API Error: {loadError}</div>}

      <ErrorBoundary key={variant}>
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
              matchCacheRef.current.set(summary.id, { summary, replay: rep });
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
              navigateTo(gamePath(variant, qs ? `leaderboard?${qs}` : "leaderboard"));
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
