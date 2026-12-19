import type { GameVariant, MatchSummary } from "../../src/shared/types";

/** Replays loaded per page; filters only see the pages loaded so far. */
export const REPLAY_PAGE_SIZE = 120;

export type MatchOutcomeFilter = "all" | "win" | "draw";
export type ParticipantRoleFilter = "any" | "winner" | "non-winner";
export type MultiMatchMode = "all" | "any";
export type MatchSortKey = "newest" | "longest" | "shortest" | "most-stalls" | "most-bounces";

export type MatchTraitKey =
  | "blitz"
  | "late-zone"
  | "stalled"
  | "fault-dq"
  | "ffa"
  | "ricochet"
  | "self-kill"
  | "zone-kill"
  | "high-bounce"
  | "rear-hit"
  | "ram"
  | "resupply";

const VALID_TRAITS = new Set<MatchTraitKey>([
  "blitz",
  "late-zone",
  "stalled",
  "fault-dq",
  "ffa",
  "ricochet",
  "self-kill",
  "zone-kill",
  "high-bounce",
  "rear-hit",
  "ram",
  "resupply"
]);

const VALID_SORTS = new Set<MatchSortKey>(["newest", "longest", "shortest", "most-stalls", "most-bounces"]);

export interface MatchFilterState {
  models: string[];
  strategies: string[];
  matchMode: MultiMatchMode;
  role: ParticipantRoleFilter;
  outcome: MatchOutcomeFilter;
  seed: string;
  traits: MatchTraitKey[];
  sort: MatchSortKey;
}

export const EMPTY_MATCH_FILTER: MatchFilterState = {
  models: [],
  strategies: [],
  matchMode: "all",
  role: "any",
  outcome: "all",
  seed: "",
  traits: [],
  sort: "newest"
};

export interface TraitDefinition {
  key: MatchTraitKey;
  label: string;
  title: string;
  tone?: "neutral" | "amber" | "red" | "blue" | "green";
}

export function totalStalledTicks(m: MatchSummary): number {
  return m.participants.reduce((sum, p) => sum + (p.stalledTicks ?? 0), 0);
}

export function hasFaultOrDq(m: MatchSummary): boolean {
  return m.participants.some((p) => p.faults > 0 || Boolean(p.disqualifiedReason));
}

export function matchHasTrait(m: MatchSummary, trait: MatchTraitKey): boolean {
  const h = m.highlights;
  const isTactical = m.gameVariant === "tactical-fog";
  switch (trait) {
    case "blitz":
      return m.outcome === "win" && m.totalTicks < 300;
    case "late-zone":
      return m.totalTicks >= (isTactical ? 1800 : 1500);
    case "stalled":
      return totalStalledTicks(m) > 0;
    case "fault-dq":
      return hasFaultOrDq(m);
    case "ffa":
      return m.participants.length > 2 || m.mode.startsWith("ffa");
    case "ricochet":
      return Boolean(h && (h.ricochetKills > 0 || (isTactical && (h.ricochetHits ?? 0) > 0)));
    case "self-kill":
      return Boolean(h && h.selfKills > 0);
    case "zone-kill":
      return Boolean(h && h.zoneKills > 0);
    case "high-bounce":
      return Boolean(h && h.bounces >= 15);
    case "rear-hit":
      return Boolean(h && (h.rearHits ?? 0) > 0);
    case "ram":
      return Boolean(h && (h.ramHits ?? 0) > 0);
    case "resupply":
      return Boolean(h && (h.resupplies ?? 0) > 0);
  }
}

export function getTraitDefinitions(variant: GameVariant, matches: MatchSummary[]): TraitDefinition[] {
  const isTactical = variant === "tactical-fog";
  const hasAnyHighlights = matches.some((m) => Boolean(m.highlights));
  const hasAnyFfa = !isTactical && matches.some((m) => matchHasTrait(m, "ffa"));

  const base: TraitDefinition[] = [
    { key: "blitz", label: "Blitz <15s", title: "Decided in under 300 ticks (15s)", tone: "green" },
    {
      key: "late-zone",
      label: isTactical ? "Endgame >=90s" : "Safe Zone >=75s",
      title: isTactical ? "Reached late endgame (>= 1800 ticks)" : "Entered Classic 75s shrinking safe zone (>= 1500 ticks)",
      tone: "amber"
    },
    { key: "stalled", label: "Thinking Stall", title: "At least one strategy incurred thinking coasting ticks", tone: "amber" },
    { key: "fault-dq", label: "Fault / DQ", title: "Contains a runtime fault or disqualification", tone: "red" }
  ];

  if (hasAnyFfa) {
    base.push({ key: "ffa", label: "FFA", title: "3-tank or 4-tank free-for-all match", tone: "blue" });
  }

  if (hasAnyHighlights) {
    if (isTactical) {
      base.push(
        { key: "ricochet", label: "Ricochet", title: "Contains at least one bank-shot hit or kill", tone: "blue" },
        { key: "rear-hit", label: "Rear Armor", title: "Contains a 3-damage rear armor flank hit", tone: "green" },
        { key: "ram", label: "Ramming", title: "Contains a high-speed hull ram collision", tone: "amber" },
        { key: "resupply", label: "Resupply", title: "At least one squad reloaded at an ammo depot", tone: "neutral" }
      );
    } else {
      base.push(
        { key: "ricochet", label: "Ricochet Kill", title: "Contains a kill scored via a bounced shell", tone: "blue" },
        { key: "self-kill", label: "Self-Kill", title: "A tank eliminated itself with its own shell", tone: "red" },
        { key: "zone-kill", label: "Zone Kill", title: "A tank was eliminated outside the shrinking safe zone", tone: "amber" },
        { key: "high-bounce", label: "High Bounce", title: "Intense ricochet exchange (>= 15 wall bounces)", tone: "neutral" }
      );
    }
  }

  return base;
}

export interface FilterFacets {
  models: Array<{ value: string; count: number }>;
  strategies: Array<{ value: string; model: string; count: number }>;
  traitCounts: Record<MatchTraitKey, number>;
  outcomeCounts: { all: number; win: number; draw: number };
}

export function extractFilterFacets(matches: MatchSummary[], selectedModels: string[]): FilterFacets {
  const modelSet = new Set(selectedModels);
  const modelMap = new Map<string, number>();
  const stratMap = new Map<string, { model: string; count: number }>();
  const outcomeCounts = { all: matches.length, win: 0, draw: 0 };
  const traitCounts: Record<MatchTraitKey, number> = {
    blitz: 0,
    "late-zone": 0,
    stalled: 0,
    "fault-dq": 0,
    ffa: 0,
    ricochet: 0,
    "self-kill": 0,
    "zone-kill": 0,
    "high-bounce": 0,
    "rear-hit": 0,
    ram: 0,
    resupply: 0
  };

  for (const m of matches) {
    if (m.outcome === "win") outcomeCounts.win++;
    else outcomeCounts.draw++;

    const seenModels = new Set<string>();
    const seenStrats = new Set<string>();
    for (const p of m.participants) {
      const model = (p.model || "unknown").trim();
      if (!seenModels.has(model)) {
        seenModels.add(model);
        modelMap.set(model, (modelMap.get(model) ?? 0) + 1);
      }
      if (modelSet.size === 0 || modelSet.has(model)) {
        if (!seenStrats.has(p.name)) {
          seenStrats.add(p.name);
          const prev = stratMap.get(p.name);
          stratMap.set(p.name, { model, count: (prev?.count ?? 0) + 1 });
        }
      }
    }

    for (const key of Object.keys(traitCounts) as MatchTraitKey[]) {
      if (matchHasTrait(m, key)) traitCounts[key]++;
    }
  }

  return {
    models: Array.from(modelMap.entries())
      .map(([value, count]) => ({ value, count }))
      .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value)),
    strategies: Array.from(stratMap.entries())
      .map(([value, info]) => ({ value, model: info.model, count: info.count }))
      .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value)),
    traitCounts,
    outcomeCounts
  };
}

export function countActiveMatchFilters(f: MatchFilterState): number {
  let n = f.models.length + f.strategies.length + f.traits.length;
  if (f.outcome !== "all") n += 1;
  if (f.seed.trim()) n += 1;
  if (f.role !== "any" && (f.models.length > 0 || f.strategies.length > 0)) n += 1;
  if (f.sort !== "newest") n += 1;
  return n;
}

export function hasActiveMatchFilters(f: MatchFilterState): boolean {
  return countActiveMatchFilters(f) > 0;
}

export function applyMatchFilters(matches: MatchSummary[], f: MatchFilterState): MatchSummary[] {
  const cleanSeed = f.seed.trim().replace(/^#/, "");
  const filtered = matches.filter((m) => {
    if (f.outcome !== "all" && m.outcome !== f.outcome) return false;
    if (cleanSeed && !String(m.seed).includes(cleanSeed)) return false;

    const pModels = m.participants.map((p) => (p.model || "unknown").trim());
    const pNames = m.participants.map((p) => p.name);

    if (f.models.length > 0) {
      const ok =
        f.matchMode === "all"
          ? f.models.every((wanted) => pModels.includes(wanted))
          : f.models.some((wanted) => pModels.includes(wanted));
      if (!ok) return false;
    }

    if (f.strategies.length > 0) {
      const ok =
        f.matchMode === "all"
          ? f.strategies.every((wanted) => pNames.includes(wanted))
          : f.strategies.some((wanted) => pNames.includes(wanted));
      if (!ok) return false;
    }

    if ((f.models.length > 0 || f.strategies.length > 0) && f.role !== "any") {
      const matchedParticipants = m.participants.filter((p) => {
        const model = (p.model || "unknown").trim();
        const modelHit = f.models.length === 0 || f.models.includes(model);
        const stratHit = f.strategies.length === 0 || f.strategies.includes(p.name);
        return modelHit && stratHit;
      });
      if (matchedParticipants.length === 0) return false;
      if (f.role === "winner") {
        if (m.outcome !== "win") return false;
        if (!matchedParticipants.some((p) => p.strategyId === m.winnerStrategyId)) return false;
      } else if (f.role === "non-winner") {
        if (m.outcome === "win" && matchedParticipants.every((p) => p.strategyId === m.winnerStrategyId)) {
          return false;
        }
      }
    }

    for (const trait of f.traits) {
      if (!matchHasTrait(m, trait)) return false;
    }

    return true;
  });

  if (f.sort === "newest") return filtered;
  const sorted = [...filtered];
  if (f.sort === "longest") sorted.sort((a, b) => b.totalTicks - a.totalTicks);
  else if (f.sort === "shortest") sorted.sort((a, b) => a.totalTicks - b.totalTicks);
  else if (f.sort === "most-stalls") {
    sorted.sort((a, b) => totalStalledTicks(b) - totalStalledTicks(a) || b.totalTicks - a.totalTicks);
  } else if (f.sort === "most-bounces") {
    sorted.sort((a, b) => (b.highlights?.bounces ?? 0) - (a.highlights?.bounces ?? 0) || b.totalTicks - a.totalTicks);
  }
  return sorted;
}

export interface MatchTraitBadge {
  label: string;
  tone: "neutral" | "amber" | "red" | "blue" | "green";
  title?: string;
}

export function getMatchTraitBadges(m: MatchSummary): MatchTraitBadge[] {
  const badges: MatchTraitBadge[] = [];
  const h = m.highlights;
  const stalls = totalStalledTicks(m);
  const isTactical = m.gameVariant === "tactical-fog";

  if (hasFaultOrDq(m)) {
    const dq = m.participants.some((p) => Boolean(p.disqualifiedReason));
    badges.push({ label: dq ? "DQ" : "Fault", tone: "red", title: "Contains a runtime fault or disqualification" });
  }
  if (stalls > 0) {
    badges.push({ label: `${stalls}t stall`, tone: "amber", title: "Total thinking coasting ticks across participants" });
  }
  if (h) {
    if (h.ricochetKills > 0) {
      badges.push({ label: `Ricochet ×${h.ricochetKills}`, tone: "blue", title: "Kill scored by a bounced shell" });
    } else if (isTactical && (h.ricochetHits ?? 0) > 0) {
      badges.push({ label: `Bank ×${h.ricochetHits}`, tone: "blue", title: "Bank-shot hit off a wall" });
    }
    if (h.selfKills > 0) {
      badges.push({ label: "Self-Kill", tone: "red", title: "Tank eliminated by its own shell" });
    }
    if (h.zoneKills > 0) {
      badges.push({ label: "Zone Kill", tone: "amber", title: "Eliminated outside shrinking safe zone" });
    }
    if (isTactical && (h.rearHits ?? 0) > 0) {
      badges.push({ label: `Rear ×${h.rearHits}`, tone: "green", title: "3-damage rear armor flanking hit" });
    }
    if (isTactical && (h.ramHits ?? 0) > 0) {
      badges.push({ label: `Ram ×${h.ramHits}`, tone: "amber", title: "High-speed hull ram collision" });
    }
    if (isTactical && (h.resupplies ?? 0) > 0) {
      badges.push({ label: `Reload ×${h.resupplies}`, tone: "neutral", title: "Ammo depot resupply completed" });
    }
  } else if (m.totalTicks >= (isTactical ? 1800 : 1500)) {
    badges.push({ label: isTactical ? "Endgame" : "Safe Zone", tone: "amber" });
  }
  if (m.outcome === "win" && m.totalTicks < 300) {
    badges.push({ label: "Blitz", tone: "green", title: "Decided in under 15 seconds" });
  }
  return badges.slice(0, 4);
}

const FILTER_PARAM_KEYS = ["models", "strategies", "mm", "role", "outcome", "seed", "traits", "sort"] as const;

export function parseFilterFromSearch(search: string): MatchFilterState {
  const params = new URLSearchParams(search || "");
  const splitList = (raw: string | null) =>
    raw
      ? Array.from(
          new Set(
            raw
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          )
        )
      : [];

  const models = splitList(params.get("models"));
  const strategies = splitList(params.get("strategies"));
  const matchMode: MultiMatchMode = params.get("mm") === "any" ? "any" : "all";
  const rawRole = params.get("role");
  const role: ParticipantRoleFilter =
    rawRole === "winner" || rawRole === "non-winner" ? rawRole : "any";
  const rawOutcome = params.get("outcome");
  const outcome: MatchOutcomeFilter =
    rawOutcome === "win" || rawOutcome === "draw" ? rawOutcome : "all";
  const seed = (params.get("seed") || "").trim();
  const traits = splitList(params.get("traits")).filter((t): t is MatchTraitKey =>
    VALID_TRAITS.has(t as MatchTraitKey)
  );
  const rawSort = params.get("sort");
  const sort: MatchSortKey = rawSort && VALID_SORTS.has(rawSort as MatchSortKey) ? (rawSort as MatchSortKey) : "newest";

  return {
    models,
    strategies,
    matchMode,
    role: models.length > 0 || strategies.length > 0 ? role : "any",
    outcome,
    seed,
    traits,
    sort
  };
}

export function serializeFilterToSearch(filter: MatchFilterState, existingSearch = ""): string {
  const params = new URLSearchParams(existingSearch || "");
  for (const key of FILTER_PARAM_KEYS) params.delete(key);

  if (filter.models.length > 0) params.set("models", filter.models.join(","));
  if (filter.strategies.length > 0) params.set("strategies", filter.strategies.join(","));
  if ((filter.models.length >= 2 || filter.strategies.length >= 2) && filter.matchMode === "any") {
    params.set("mm", "any");
  }
  if ((filter.models.length > 0 || filter.strategies.length > 0) && filter.role !== "any") {
    params.set("role", filter.role);
  }
  if (filter.outcome !== "all") params.set("outcome", filter.outcome);
  if (filter.seed.trim()) params.set("seed", filter.seed.trim().replace(/^#/, ""));
  if (filter.traits.length > 0) params.set("traits", filter.traits.join(","));
  if (filter.sort !== "newest") params.set("sort", filter.sort);

  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

export function syncFilterToUrl(filter: MatchFilterState): void {
  if (typeof window === "undefined" || !window.history?.replaceState) return;
  const nextSearch = serializeFilterToSearch(filter, window.location.search);
  const nextUrl = `${window.location.pathname}${nextSearch}${window.location.hash}`;
  if (`${window.location.pathname}${window.location.search}${window.location.hash}` !== nextUrl) {
    window.history.replaceState(window.history.state, "", nextUrl);
  }
}

export interface H2HSeatSplit {
  wins: number;
  draws: number;
  losses: number;
}

export interface H2HBreakdown {
  matches: MatchSummary[];
  bySeed: Array<{ seed: number; matches: MatchSummary[] }>;
  rowWins: number;
  draws: number;
  colWins: number;
  rowScorePct: number;
  rowAsSeat0: H2HSeatSplit;
  rowAsSeat1: H2HSeatSplit;
  avgTicks: number;
  totalStalls: number;
}

export function computeH2HBreakdown(
  allMatches: MatchSummary[],
  rowStrategyId: string,
  colStrategyId: string
): H2HBreakdown {
  const pairMatches = allMatches.filter((m) => {
    const ids = m.participants.map((p) => p.strategyId);
    return ids.includes(rowStrategyId) && ids.includes(colStrategyId);
  });

  let rowWins = 0;
  let draws = 0;
  let colWins = 0;
  let totalTicks = 0;
  let totalStalls = 0;
  const rowAsSeat0: H2HSeatSplit = { wins: 0, draws: 0, losses: 0 };
  const rowAsSeat1: H2HSeatSplit = { wins: 0, draws: 0, losses: 0 };
  const seedMap = new Map<number, MatchSummary[]>();

  for (const m of pairMatches) {
    totalTicks += m.totalTicks;
    totalStalls += totalStalledTicks(m);

    const rowPart = m.participants.find((p) => p.strategyId === rowStrategyId);
    const bucket = rowPart && rowPart.seat === 0 ? rowAsSeat0 : rowAsSeat1;

    if (m.outcome === "draw" || !m.winnerStrategyId) {
      draws++;
      bucket.draws++;
    } else if (m.winnerStrategyId === rowStrategyId) {
      rowWins++;
      bucket.wins++;
    } else if (m.winnerStrategyId === colStrategyId) {
      colWins++;
      bucket.losses++;
    } else {
      draws++;
      bucket.draws++;
    }

    const list = seedMap.get(m.seed) ?? [];
    list.push(m);
    seedMap.set(m.seed, list);
  }

  const total = pairMatches.length;
  const rowScorePct = total > 0 ? Math.round(((rowWins + 0.5 * draws) / total) * 1000) / 10 : 0;
  const bySeed = Array.from(seedMap.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([seed, matches]) => ({ seed, matches }));

  return {
    matches: pairMatches,
    bySeed,
    rowWins,
    draws,
    colWins,
    rowScorePct,
    rowAsSeat0,
    rowAsSeat1,
    avgTicks: total > 0 ? Math.round(totalTicks / total) : 0,
    totalStalls
  };
}
