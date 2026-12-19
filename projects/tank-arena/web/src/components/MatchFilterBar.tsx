import React, { useEffect, useRef, useState } from "react";
import type { GameVariant, MatchSummary } from "../../../src/shared/types";
import {
  countActiveMatchFilters,
  EMPTY_MATCH_FILTER,
  extractFilterFacets,
  getMatchTraitBadges,
  getTraitDefinitions,
  hasActiveMatchFilters,
  type MatchFilterState,
  type MatchOutcomeFilter,
  type MatchSortKey,
  type MatchTraitKey,
  type MultiMatchMode,
  type ParticipantRoleFilter
} from "../matchFilters";

interface MultiSelectProps {
  label: string;
  options: Array<{ value: string; count: number; sub?: string }>;
  selected: string[];
  onChange: (next: string[]) => void;
}

const MultiSelectDropdown: React.FC<MultiSelectProps> = ({ label, options, selected, onChange }) => {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onDocClick = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDocClick);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const toggle = (val: string) => {
    onChange(selected.includes(val) ? selected.filter((x) => x !== val) : [...selected, val]);
  };

  const buttonText =
    selected.length === 0
      ? `All ${label} (${options.length})`
      : selected.length === 1
        ? selected[0]
        : `${label}: ${selected.length} selected`;

  return (
    <div className="ms-dropdown" ref={rootRef}>
      <button
        type="button"
        className={`ms-trigger ${selected.length > 0 ? "has-selection" : ""}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`Filter by ${label.toLowerCase()}`}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="ms-trigger-text">{buttonText}</span>
        <span className="ms-caret" aria-hidden="true">
          {open ? "▴" : "▾"}
        </span>
      </button>

      {open && (
        <div className="ms-popover" role="listbox" aria-multiselectable="true" aria-label={`${label} options`}>
          <div className="ms-popover-head">
            <span>{label}</span>
            {selected.length > 0 && (
              <button type="button" className="filter-reset-btn" onClick={() => onChange([])}>
                Clear
              </button>
            )}
          </div>
          {options.length === 0 ? (
            <div className="ms-empty">No options available</div>
          ) : (
            <div className="ms-options">
              {options.map((opt) => {
                const checked = selected.includes(opt.value);
                return (
                  <label key={opt.value} className={`ms-option ${checked ? "checked" : ""}`}>
                    <input type="checkbox" checked={checked} onChange={() => toggle(opt.value)} />
                    <span className="ms-option-label" title={opt.value}>
                      {opt.value}
                    </span>
                    <span className="ms-option-count mono">{opt.count}</span>
                  </label>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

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
  const [mobileOpen, setMobileOpen] = useState(false);
  const facets = extractFilterFacets(matches, filter.models);
  const traitDefs = getTraitDefinitions(variant, matches);
  const activeCount = countActiveMatchFilters(filter);
  const active = hasActiveMatchFilters(filter);
  const hasHighlights = matches.some((m) => Boolean(m.highlights));
  const showMatchMode = filter.models.length >= 2 || filter.strategies.length >= 2;
  const hasEntityFilter = filter.models.length > 0 || filter.strategies.length > 0;

  const toggleTrait = (key: MatchTraitKey) => {
    const exists = filter.traits.includes(key);
    const nextTraits = exists ? filter.traits.filter((t) => t !== key) : [...filter.traits, key];
    onChange({ ...filter, traits: nextTraits });
  };

  const handleModelsChange = (nextModels: string[]) => {
    const nextSet = new Set(nextModels);
    const validStrategies =
      nextModels.length === 0
        ? filter.strategies
        : filter.strategies.filter((sName) =>
            matches.some((m) =>
              m.participants.some((p) => p.name === sName && nextSet.has((p.model || "unknown").trim()))
            )
          );
    onChange({
      ...filter,
      models: nextModels,
      strategies: validStrategies,
      role: nextModels.length > 0 || validStrategies.length > 0 ? filter.role : "any"
    });
  };

  const handleStrategiesChange = (nextStrategies: string[]) => {
    onChange({
      ...filter,
      strategies: nextStrategies,
      role: filter.models.length > 0 || nextStrategies.length > 0 ? filter.role : "any"
    });
  };

  return (
    <div className={`match-filter-bar ${compact ? "match-filter-compact" : ""}`} aria-label="Replay Filters">
      <div className="match-filter-mobile-bar">
        <button
          type="button"
          className="match-filter-mobile-toggle"
          aria-expanded={mobileOpen}
          onClick={() => setMobileOpen((v) => !v)}
        >
          <span>
            Filters{activeCount > 0 ? ` (${activeCount} active)` : ""}
          </span>
          <span className="mono" style={{ fontSize: 11.5 }}>
            {filteredCount}/{matches.length} {mobileOpen ? "▴" : "▾"}
          </span>
        </button>
        {active && (
          <button
            type="button"
            className="filter-reset-btn"
            onClick={() => onChange({ ...EMPTY_MATCH_FILTER })}
          >
            Reset
          </button>
        )}
      </div>

      <div className={`match-filter-body ${mobileOpen ? "is-mobile-open" : ""}`}>
        <div className="match-filter-controls">
          <MultiSelectDropdown
            label="Models"
            options={facets.models}
            selected={filter.models}
            onChange={handleModelsChange}
          />

          <MultiSelectDropdown
            label="Strategies"
            options={facets.strategies.map((s) => ({ value: s.value, count: s.count, sub: s.model }))}
            selected={filter.strategies}
            onChange={handleStrategiesChange}
          />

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

        {(hasEntityFilter || showMatchMode) && (
          <div className="match-filter-selected-row">
            {filter.models.map((m) => (
              <button
                key={`m:${m}`}
                type="button"
                className="selected-pill mono"
                title={`Remove model filter ${m}`}
                onClick={() => handleModelsChange(filter.models.filter((x) => x !== m))}
              >
                <span>{m}</span>
                <span aria-hidden="true">×</span>
              </button>
            ))}
            {filter.strategies.map((s) => (
              <button
                key={`s:${s}`}
                type="button"
                className="selected-pill selected-pill-strat"
                title={`Remove strategy filter ${s}`}
                onClick={() => handleStrategiesChange(filter.strategies.filter((x) => x !== s))}
              >
                <span>{s}</span>
                <span aria-hidden="true">×</span>
              </button>
            ))}

            {showMatchMode && (
              <div className="match-mode-toggle" role="group" aria-label="Multi-select match mode">
                {(["all", "any"] as MultiMatchMode[]).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    className={`match-mode-btn ${filter.matchMode === mode ? "active" : ""}`}
                    title={
                      mode === "all"
                        ? "Match must include ALL selected models/strategies (head-to-head)"
                        : "Match includes ANY of the selected models/strategies"
                    }
                    onClick={() => onChange({ ...filter, matchMode: mode })}
                  >
                    {mode === "all" ? "All (H2H)" : "Any"}
                  </button>
                ))}
              </div>
            )}

            {hasEntityFilter && (
              <select
                className="match-role-select"
                aria-label="Participant role"
                value={filter.role}
                onChange={(e) => onChange({ ...filter, role: e.target.value as ParticipantRoleFilter })}
              >
                <option value="any">Any Result</option>
                <option value="winner">Won Match</option>
                <option value="non-winner">Lost / Draw</option>
              </select>
            )}
          </div>
        )}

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
