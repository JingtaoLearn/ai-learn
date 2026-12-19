import React, { useEffect, useRef, useState } from "react";
import type { GameVariant, MatchReplay, MatchSummary } from "../../../src/shared/types";
import { api } from "../api";
import { stripVersionSuffix } from "../format";
import { navigateTo } from "../router";
import { ArenaCanvas } from "./ArenaCanvas";
import { MatchTraitBadges } from "./MatchFilterBar";
import { TacticalCanvas } from "./TacticalCanvas";

interface Props {
  envId?: string;
  matches: MatchSummary[];
  activeMatchId: string | null;
  gamePath: (variant: GameVariant, subPath?: string) => string;
  onSelectMatch: (matchId: string) => void;
  onClose: () => void;
  backLabel?: string;
  onBack?: () => void;
}

export const ReplayModal: React.FC<Props> = ({
  envId,
  matches,
  activeMatchId,
  gamePath,
  onSelectMatch,
  onClose,
  backLabel,
  onBack
}) => {
  const [replay, setReplay] = useState<MatchReplay | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const cacheRef = useRef<Map<string, MatchReplay>>(new Map());

  const currentIdx = activeMatchId ? matches.findIndex((m) => m.id === activeMatchId) : -1;
  const activeSummary = currentIdx >= 0 ? matches[currentIdx] : null;
  const prevMatch = currentIdx > 0 ? matches[currentIdx - 1] : null;
  const nextMatch = currentIdx >= 0 && currentIdx < matches.length - 1 ? matches[currentIdx + 1] : null;

  // Lock background scroll while modal is open
  useEffect(() => {
    if (!activeMatchId) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [activeMatchId]);

  // Keyboard navigation: Escape closes, Left/Right step through filtered matches
  useEffect(() => {
    if (!activeMatchId) return;
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT")) {
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (e.key === "ArrowLeft" && prevMatch) {
        e.preventDefault();
        onSelectMatch(prevMatch.id);
      } else if (e.key === "ArrowRight" && nextMatch) {
        e.preventDefault();
        onSelectMatch(nextMatch.id);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [activeMatchId, prevMatch, nextMatch, onClose, onSelectMatch]);

  // Load replay lazily with in-memory cache for snappy Prev/Next stepping
  useEffect(() => {
    if (!activeMatchId) {
      setReplay(null);
      setError(null);
      return;
    }
    const cached = cacheRef.current.get(activeMatchId);
    if (cached) {
      setReplay(cached);
      setLoading(false);
      setError(null);
      return;
    }
    const ac = new AbortController();
    setLoading(true);
    setError(null);
    setReplay(null);
    api
      .getMatch(activeMatchId, ac.signal, envId)
      .then((res) => {
        if (ac.signal.aborted) return;
        if (cacheRef.current.size > 16) {
          const oldest = cacheRef.current.keys().next().value;
          if (oldest) cacheRef.current.delete(oldest);
        }
        cacheRef.current.set(activeMatchId, res.replay);
        setReplay(res.replay);
        setLoading(false);
      })
      .catch((err) => {
        if (ac.signal.aborted) return;
        setError(err instanceof Error ? err.message : "Failed to load replay");
        setLoading(false);
      });
    return () => ac.abort();
  }, [activeMatchId, envId]);

  if (!activeMatchId) return null;

  const variant: GameVariant = activeSummary?.gameVariant || replay?.variant || "classic";
  const fullPath = gamePath(variant, `matches/${activeMatchId}`);
  const replayWinner =
    replay?.winnerStrategyId
      ? replay.participants.find((p) => p.strategyId === replay.winnerStrategyId)?.name ?? null
      : null;
  const cleanWinner = stripVersionSuffix(activeSummary?.winnerName ?? replayWinner);

  const handleCopyLink = () => {
    const url = `${window.location.origin}${fullPath}`;
    navigator.clipboard?.writeText(url).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    }).catch(() => {});
  };

  return (
    <div
      className="ux-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Match Replay Modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="ux-modal-panel ux-replay-panel">
        <div className="ux-modal-header">
          <div className="ux-modal-title-group">
            {onBack && (
              <button type="button" className="btn btn-sm btn-secondary" onClick={onBack}>
                ← {backLabel || "Back"}
              </button>
            )}
            <div className="ux-modal-heading">
              <div className="ux-modal-title">
                {activeSummary ? (
                  activeSummary.participants.map((p, idx) => (
                    <React.Fragment key={p.seat}>
                      {idx > 0 && <span className="matchup-vs">vs</span>}
                      <span>{p.name}</span>
                    </React.Fragment>
                  ))
                ) : (
                  <span>Match Replay</span>
                )}
              </div>
              <div className="ux-modal-sub mono">
                {activeSummary && (
                  <>
                    <span>seed #{activeSummary.seed}</span>
                    <span>· {activeSummary.totalTicks} ticks</span>
                    <span>
                      ·{" "}
                      {activeSummary.outcome === "win" ? (
                        <strong style={{ color: "var(--green)" }}>Won by {cleanWinner}</strong>
                      ) : (
                        <strong style={{ color: "var(--amber)" }}>Draw</strong>
                      )}
                    </span>
                  </>
                )}
              </div>
            </div>
          </div>

          <div className="ux-modal-actions">
            {matches.length > 1 && currentIdx >= 0 && (
              <div className="ux-stepper" role="group" aria-label="Step through filtered matches">
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={!prevMatch}
                  title="Previous match (Left Arrow)"
                  onClick={() => prevMatch && onSelectMatch(prevMatch.id)}
                >
                  ← Prev
                </button>
                <span className="ux-stepper-pos mono">
                  {currentIdx + 1}/{matches.length}
                </span>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={!nextMatch}
                  title="Next match (Right Arrow)"
                  onClick={() => nextMatch && onSelectMatch(nextMatch.id)}
                >
                  Next →
                </button>
              </div>
            )}

            <button type="button" className="btn btn-sm btn-secondary" onClick={handleCopyLink}>
              {copied ? "Copied!" : "Copy Link"}
            </button>
            <a
              className="btn btn-sm btn-secondary"
              href={fullPath}
              onClick={(e) => {
                if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                e.preventDefault();
                onClose();
                navigateTo(fullPath);
              }}
            >
              Full Page ↗
            </a>
            <button
              type="button"
              className="ux-modal-close"
              aria-label="Close replay modal"
              onClick={onClose}
            >
              ×
            </button>
          </div>
        </div>

        <div className="ux-modal-body">
          {activeSummary && (
            <div className="ux-replay-meta-strip">
              <div className="ux-replay-participants">
                {activeSummary.participants.map((p) => (
                  <div key={p.seat} className="ux-part-chip mono">
                    <span className="ux-part-dot" style={{ background: p.color }} />
                    <strong>{p.name}</strong>
                    <span className="ux-part-model">{p.model}</span>
                    <span>
                      {p.avgTickMs.toFixed(1)}ms avg
                      {(p.stalledTicks ?? 0) > 0 ? ` · ${p.stalledTicks}t stall` : ""}
                      {p.faults > 0 ? ` · ${p.faults} fault` : ""}
                    </span>
                  </div>
                ))}
              </div>
              <MatchTraitBadges match={activeSummary} />
            </div>
          )}

          {loading && (
            <div className="ux-modal-loading">Loading 2D replay frames...</div>
          )}
          {error && (
            <div className="alert alert-err">{error}</div>
          )}
          {replay && (
            replay.variant === "tactical-fog" ? (
              <TacticalCanvas replay={replay} />
            ) : (
              <ArenaCanvas replay={replay} />
            )
          )}
        </div>
      </div>
    </div>
  );
};
