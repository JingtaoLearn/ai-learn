import React, { useEffect, useRef, useState } from "react";
import type { GameVariant, MatchReplay, MatchSummary, StrategyRecord } from "../../../src/shared/types";
import { getGameVariantMeta } from "../../../src/shared/variants";
import { api } from "../api";
import { gamePath, navigateTo } from "../router";
import { stripVersionSuffix } from "../format";
import {
  applyMatchFilters,
  EMPTY_MATCH_FILTER,
  hasActiveMatchFilters,
  parseFilterFromSearch,
  REPLAY_PAGE_SIZE,
  syncFilterToUrl,
  type MatchFilterState
} from "../matchFilters";
import { ArenaCanvas } from "./ArenaCanvas";
import { MatchFilterBar, MatchTraitBadges } from "./MatchFilterBar";
import { ReplayModal } from "./ReplayModal";
import { TacticalCanvas } from "./TacticalCanvas";

interface Props {
  isCurrent: () => boolean;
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
  onLoadOlder: (before: { createdAt: string; id: string }) => Promise<MatchSummary[]>;
}

export const ArenaTab: React.FC<Props> = ({
  isCurrent,
  variant,
  strategies: listed,
  matches,
  activeMatchId,
  activeReplay,
  loadingReplay,
  replayError,
  onRetryReplay,
  onSelectReplay,
  onMatchCreated,
  onLoadOlder
}) => {
  // Seats offer only submissions that count; the Tournament tab can still show superseded ones.
  const strategies = listed.filter((s) => !s.supersededBy);
  const meta = getGameVariantMeta(variant);
  const isTactical = variant === "tactical-fog";
  const [seatCount, setSeatCount] = useState<2 | 3 | 4>(2);
  const [choices, setSeats] = useState<string[]>([]);
  const [seedInput, setSeedInput] = useState<string>("");
  const [running, setRunning] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [matchFilter, setMatchFilter] = useState<MatchFilterState>(() =>
    typeof window !== "undefined" ? parseFilterFromSearch(window.location.search) : EMPTY_MATCH_FILTER
  );
  const [visibleLimit, setVisibleLimit] = useState(20);
  const [modalMatchId, setModalMatchId] = useState<string | null>(null);

  const updateMatchFilter = (next: MatchFilterState) => {
    setMatchFilter(next);
    setVisibleLimit(20);
    syncFilterToUrl(next);
  };

  const [older, setOlder] = useState<MatchSummary[]>([]);
  const [olderState, setOlderState] = useState<"idle" | "loading" | "done">("idle");
  // The live list refreshes in place; once older pages are loaded, matches it drops stay loaded too.
  const previousLive = useRef(matches);
  useEffect(() => {
    const liveNow = new Set(matches.map((m) => m.id));
    const dropped = previousLive.current.filter((m) => !liveNow.has(m.id));
    previousLive.current = matches;
    if (dropped.length) setOlder((prev) => (prev.length ? [...dropped, ...prev] : prev));
  }, [matches]);
  const liveIds = new Set(matches.map((m) => m.id));
  const seen = new Set<string>();
  const loadedMatches = [...matches, ...older.filter((m) => !liveIds.has(m.id))]
    .filter((m) => !seen.has(m.id) && seen.add(m.id))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  const canLoadOlder = matches.length >= REPLAY_PAGE_SIZE && olderState !== "done";
  const filteredMatches = applyMatchFilters(loadedMatches, matchFilter);
  const shownMatches = filteredMatches.slice(0, visibleLimit);

  const effectiveSeats = meta.supportsFfa ? seatCount : 2;
  const validIds = new Set(strategies.map((s) => s.id));
  const custom = strategies.filter((s) => !s.isBuiltin);
  const favorites = isTactical
    ? ["ShadowPincer", "IronVanguard"]
    : ["RicochetSniper", "PhantomDodger", "ChaserBot", "TargetDummy"];
  const defaults = [
    ...(custom.length >= 2 ? custom.map((s) => s.id) : []),
    ...favorites.map((name) => strategies.find((s) => s.name === name)?.id),
    ...validIds
  ];
  // Reserve all still-valid choices before filling newly visible or vacated seats.
  const seats = Array.from({ length: effectiveSeats }, (_, i) =>
    validIds.has(choices[i]) && choices.indexOf(choices[i]) === i ? choices[i] : ""
  );
  for (let i = 0; i < seats.length; i++) {
    seats[i] ||= defaults.find((id) => id && !seats.includes(id)) || "";
  }
  const ready = seats.every((id) => validIds.has(id)) && new Set(seats).size === effectiveSeats;

  const handleRun = async () => {
    setError(null);
    if (!ready || !isCurrent()) return;
    setRunning(true);
    try {
      const seed = seedInput.trim() ? Number(seedInput.trim()) : undefined;
      const res = await api.runMatch({ strategyIds: seats, seed });
      if (!isCurrent()) return;
      onSelectReplay(res.summary, res.replay);
      onMatchCreated();
      navigateTo(gamePath(res.summary.gameVariant, `matches/${res.summary.id}`));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunning(false);
    }
  };

  const handleLoadOlder = async () => {
    const last = loadedMatches.at(-1);
    if (!last) return;
    const oldest = { createdAt: last.createdAt, id: last.id };
    setOlderState("loading");
    try {
      const page = await onLoadOlder(oldest);
      if (!isCurrent()) return;
      setOlder((prev) => [...prev, ...page]);
      setOlderState(page.length < REPLAY_PAGE_SIZE ? "done" : "idle");
    } catch (err) {
      setOlderState("idle");
      setError(err instanceof Error ? err.message : String(err));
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
                    disabled={n > validIds.size}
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
                  {!seats[idx] && <option value="">Select a different strategy</option>}
                  {strategies.map((s) => (
                    <option key={s.id} value={s.id} disabled={s.id !== seats[idx] && seats.includes(s.id)}>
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
            <button className="btn btn-primary" disabled={running || !ready} onClick={handleRun}>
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
            <TacticalCanvas key={activeMatchId || "tac-empty"} replay={activeReplay} muted={modalMatchId !== null} />
          ) : (
            <ArenaCanvas key={activeMatchId || "empty"} replay={activeReplay} muted={modalMatchId !== null} />
          )}
        </div>
      </div>

      <div className="card">
        <div className="card-title">
          <span>Recent Matches</span>
          <span className="badge badge-neutral">
            {hasActiveMatchFilters(matchFilter) ? `${filteredMatches.length} / ${loadedMatches.length}` : loadedMatches.length}
          </span>
        </div>
        {matches.length === 0 ? (
          <p style={{ color: "var(--ink-muted)", fontSize: 13 }}>
            No {meta.label} matches recorded yet. Launch a match on the left to watch.
          </p>
        ) : (
          <>
            <MatchFilterBar
              variant={variant}
              matches={loadedMatches}
              filteredCount={filteredMatches.length}
              filter={matchFilter}
              onChange={updateMatchFilter}
              compact
            />
            {filteredMatches.length === 0 ? (
              <div className="match-filter-empty">
                <p>No matches match the current filters.</p>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => updateMatchFilter({ ...EMPTY_MATCH_FILTER })}
                >
                  Clear filters
                </button>
              </div>
            ) : (
              <>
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
                      {shownMatches.map((m) => {
                        const cleanWinner = stripVersionSuffix(m.winnerName);
                        const isActiveRow = m.id === activeMatchId || m.id === modalMatchId;
                        return (
                          <tr key={m.id} className={isActiveRow ? "match-row-active" : undefined}>
                            <td>
                              <div className="matchup-stack">
                                <div
                                  className="matchup-line"
                                  title={m.participants.map((p) => `${p.name} [${p.model}]`).join(" vs ")}
                                >
                                  {m.participants.map((p, idx) => (
                                    <React.Fragment key={p.seat}>
                                      {idx > 0 && <span className="matchup-vs">vs</span>}
                                      <span>{p.name}</span>
                                    </React.Fragment>
                                  ))}
                                </div>
                                <div className="match-meta-line mono">
                                  <button
                                    type="button"
                                    className="match-meta-link"
                                    title="Filter matches on this map seed"
                                    onClick={() => updateMatchFilter({ ...matchFilter, seed: String(m.seed) })}
                                  >
                                    #{m.seed}
                                  </button>
                                  <span>· {m.totalTicks}t</span>
                                  {Array.from(new Set(m.participants.map((p) => (p.model || "unknown").trim()))).map(
                                    (model) => {
                                      const selected = matchFilter.models.includes(model);
                                      return (
                                        <button
                                          key={model}
                                          type="button"
                                          className={`match-model-tag ${selected ? "active" : ""}`}
                                          title={`Toggle model filter ${model}`}
                                          onClick={() =>
                                            updateMatchFilter({
                                              ...matchFilter,
                                              models: selected
                                                ? matchFilter.models.filter((x) => x !== model)
                                                : [...matchFilter.models, model]
                                            })
                                          }
                                        >
                                          {model}
                                        </button>
                                      );
                                    }
                                  )}
                                </div>
                                <MatchTraitBadges match={m} />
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
                                  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                                  e.preventDefault();
                                  setModalMatchId(m.id);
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
                {filteredMatches.length > visibleLimit && (
                  <div style={{ marginTop: 10, textAlign: "center" }}>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => setVisibleLimit((n) => n + 25)}
                    >
                      Show more ({filteredMatches.length - visibleLimit} remaining)
                    </button>
                  </div>
                )}
              </>
            )}
            {canLoadOlder && (
              <div className="match-older" style={{ marginTop: 10, textAlign: "center", fontSize: 12, color: "var(--ink-muted)" }}>
                <span>Filters search the {loadedMatches.length} newest replays loaded so far. </span>
                <button type="button" className="btn btn-sm" disabled={olderState === "loading"} onClick={handleLoadOlder}>
                  {olderState === "loading" ? "Loading…" : `Load ${REPLAY_PAGE_SIZE} older replays`}
                </button>
              </div>
            )}
          </>
        )}
      </div>

      <ReplayModal
        envId={matches[0]?.envId}
        matches={filteredMatches}
        activeMatchId={modalMatchId}
        gamePath={gamePath}
        onSelectMatch={setModalMatchId}
        onClose={() => setModalMatchId(null)}
      />
    </div>
  );
};
