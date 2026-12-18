import React from "react";
import type { GameVariant, MatchSummary } from "../../../src/shared/types";
import {
  EMPTY_MATCH_FILTER,
  extractFilterFacets,
  getMatchTraitBadges,
  getTraitDefinitions,
  hasActiveMatchFilters,
  type MatchFilterState,
  type MatchOutcomeFilter,
  type MatchSortKey,
  type MatchTraitKey,
  type ParticipantRoleFilter
} from "../matchFilters";

interface Props {
  variant: GameVariant;
  matches: MatchSummary[];
  filteredCount: number;
  filter: MatchFilterState;
  onChange: (next: MatchFilterState) => void;
  compact?: boolean;
}

export const MatchFilterBar: React.FC<Props> = ({
  variant,
  matches,
  filteredCount,
  filter,
  onChange,
  compact = false
}) => {
  const facets = extractFilterFacets(matches, filter.model);
  const traitDefs = getTraitDefinitions(variant, matches);
  const active = hasActiveMatchFilters(filter);
  const hasHighlights = matches.some((m) => Boolean(m.highlights));

  const toggleTrait = (key: MatchTraitKey) => {
    const exists = filter.traits.includes(key);
    const nextTraits = exists ? filter.traits.filter((t) => t !== key) : [...filter.traits, key];
    onChange({ ...filter, traits: nextTraits });
  };

  return (
    <div className={`match-filter-bar ${compact ? "match-filter-compact" : ""}`} aria-label="Replay Filters">
      <div className="match-filter-controls">
        <select
          aria-label="Filter by model"
          value={filter.model}
          onChange={(e) => {
            const nextModel = e.target.value;
            // Clear strategy if it doesn't belong to the newly chosen model
            const nextStrat =
              filter.strategy &&
              nextModel &&
              !matches.some((m) =>
                m.participants.some((p) => p.name === filter.strategy && (p.model || "unknown").trim() === nextModel)
              )
                ? ""
                : filter.strategy;
            onChange({
              ...filter,
              model: nextModel,
              strategy: nextStrat,
              role: nextModel || nextStrat ? filter.role : "any"
            });
          }}
        >
          <option value="">All Models ({facets.models.length})</option>
          {facets.models.map((m) => (
            <option key={m.value} value={m.value}>
              {m.value} ({m.count})
            </option>
          ))}
        </select>

        <select
          aria-label="Filter by strategy"
          value={filter.strategy}
          onChange={(e) => {
            const nextStrat = e.target.value;
            onChange({
              ...filter,
              strategy: nextStrat,
              role: filter.model || nextStrat ? filter.role : "any"
            });
          }}
        >
          <option value="">All Strategies ({facets.strategies.length})</option>
          {facets.strategies.map((s) => (
            <option key={s.value} value={s.value}>
              {s.value} ({s.count})
            </option>
          ))}
        </select>

        {(filter.model || filter.strategy) && (
          <select
            aria-label="Participant role"
            value={filter.role}
            onChange={(e) => onChange({ ...filter, role: e.target.value as ParticipantRoleFilter })}
          >
            <option value="any">Any Result</option>
            <option value="winner">Won Match</option>
            <option value="non-winner">Lost / Draw</option>
          </select>
        )}

        <input
          type="text"
          className="match-filter-seed mono"
          aria-label="Filter by map seed"
          placeholder="Seed #"
          value={filter.seed}
          onChange={(e) => onChange({ ...filter, seed: e.target.value })}
        />

        <select
          aria-label="Sort matches"
          value={filter.sort}
          onChange={(e) => onChange({ ...filter, sort: e.target.value as MatchSortKey })}
        >
          <option value="newest">Sort: Newest</option>
          <option value="longest">Sort: Longest</option>
          <option value="shortest">Sort: Shortest</option>
          <option value="most-stalls">Sort: Most Stalls</option>
          {hasHighlights && <option value="most-bounces">Sort: Most Bounces</option>}
        </select>
      </div>

      <div className="match-filter-chips">
        {(["all", "win", "draw"] as MatchOutcomeFilter[]).map((o) => {
          const count = facets.outcomeCounts[o];
          if (o === "draw" && count === 0 && filter.outcome !== "draw") return null;
          return (
            <button
              key={o}
              type="button"
              className={`filter-chip ${filter.outcome === o ? "active" : ""}`}
              onClick={() => onChange({ ...filter, outcome: o })}
            >
              {o === "all" ? "All" : o === "win" ? "Wins" : "Draws"}{" "}
              <span className="filter-chip-count">{count}</span>
            </button>
          );
        })}

        <span className="filter-chip-sep" aria-hidden="true" />

        {traitDefs.map((t) => {
          const count = facets.traitCounts[t.key];
          const selected = filter.traits.includes(t.key);
          return (
            <button
              key={t.key}
              type="button"
              className={`filter-chip ${selected ? "active" : ""} ${count === 0 && !selected ? "filter-chip-empty" : ""}`}
              title={t.title}
              aria-pressed={selected}
              onClick={() => toggleTrait(t.key)}
            >
              {t.label} <span className="filter-chip-count">{count}</span>
            </button>
          );
        })}
      </div>

      {active && (
        <div className="match-filter-summary">
          <span>
            Showing <strong>{filteredCount}</strong> of {matches.length} matches
          </span>
          <button
            type="button"
            className="filter-reset-btn"
            onClick={() => onChange({ ...EMPTY_MATCH_FILTER })}
          >
            Reset filters
          </button>
        </div>
      )}
    </div>
  );
};

export const MatchTraitBadges: React.FC<{ match: MatchSummary }> = ({ match }) => {
  const badges = getMatchTraitBadges(match);
  if (badges.length === 0) return null;
  return (
    <div className="match-trait-row">
      {badges.map((b) => (
        <span key={b.label} className={`badge badge-${b.tone} match-trait-pill`} title={b.title}>
          {b.label}
        </span>
      ))}
    </div>
  );
};
