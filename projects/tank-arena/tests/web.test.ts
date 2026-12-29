import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import type {
  EvalExperimentRecord, EvalPiCatalog, EvalRoundSummary, EvalRunnerMemory, MatchReplay, RatingEntry, StrategyRecord, TournamentSummary
} from "../src/shared/types";
import {
  DEFAULT_SANDBOX_MEMORY_GB, evalRoundMatches, MAX_TOURNAMENT_STRATEGIES, maxEvalCompetitors, sandboxMemoryFit, tournamentGames,
  tournamentLimits
} from "../src/shared/evaluation";
import { App } from "../web/src/App";
import { api, type ApiSpec, type EvalConsoleStatus } from "../web/src/api";
import { ArenaTab } from "../web/src/components/ArenaTab";
import { ArenaCanvas } from "../web/src/components/ArenaCanvas";
import {
  CostDisplay, EvalBudget, EvalConsole, EvalExperimentControls, EvalRoundStandings, EvalRunControls, TaskDuration, TaskResult,
  TaskSkills
} from "../web/src/components/EvalTab";
import { LeaderboardTab } from "../web/src/components/LeaderboardTab";
import { visionPolygon } from "../web/src/components/tacticalRenderer";
import { isCarried, SCORE_DELTA_HINT } from "../web/src/components/StandingBadges";
import { formatDurationSec } from "../web/src/format";
import { TacticalCanvas } from "../web/src/components/TacticalCanvas";
import { PromptsTab } from "../web/src/components/PromptsTab";
import { SubmitTab } from "../web/src/components/SubmitTab";
import { TournamentTab } from "../web/src/components/TournamentTab";
import { experimentEvalPath, navigateTo, parseRoute, replaceTo } from "../web/src/router";
import {
  applyMatchFilters,
  computeH2HBreakdown,
  EMPTY_MATCH_FILTER,
  extractFilterFacets,
  getMatchTraitBadges,
  parseFilterFromSearch,
  serializeFilterToSearch
} from "../web/src/matchFilters";
import { H2HModal } from "../web/src/components/H2HModal";
import { LiveRefreshBadge } from "../web/src/components/LiveRefreshBadge";
import { MatchFilterBar } from "../web/src/components/MatchFilterBar";

const envId = "a".repeat(64);

function strategy(id: string): StrategyRecord {
  return { id, envId, gameVariant: "classic", name: id, version: "20261201-010000", model: "human",
    iterationRound: 1, isBuiltin: false } as StrategyRecord;
}

function page(path: string) {
  vi.stubGlobal("localStorage", { getItem: () => null });
  vi.stubGlobal("window", { location: new URL(path, "https://arena.test") });
  return renderToStaticMarkup(createElement(App));
}

afterEach(() => vi.unstubAllGlobals());

it("keeps Tactical Fog on the Auto Eval round trip and respects an explicit Classic choice", () => {
  const dashboard = `/env/${envId}/eval`;
  const arena = `/env/${envId}/games/tactical-fog/arena`;
  expect(page(arena)).toContain(`href="${dashboard}?variant=tactical-fog"`);
  expect(page(`${dashboard}?variant=tactical-fog`)).toContain(`href="${arena}"`);
  expect(page(`${dashboard}?variant=classic`)).toContain(`href="/env/${envId}/games/classic/arena"`);
  expect(parseRoute(dashboard, "")).toMatchObject({ tab: "eval", envId });
});

function browser(start: string) {
  const entries = [new URL(start, "https://arena.test")];
  let index = 0;
  const window = {
    get location() { return entries[index]; },
    history: {
      pushState: (_: unknown, __: string, url: string) => { entries.splice(++index, Infinity, new URL(url, entries[0])); },
      replaceState: (_: unknown, __: string, url: string) => { entries[index] = new URL(url, entries[0]); },
      back: () => { index--; },
      forward: () => { index++; }
    },
    dispatchEvent: () => true
  };
  vi.stubGlobal("window", window);
  vi.stubGlobal("localStorage", { getItem: () => null });
  vi.stubGlobal("PopStateEvent", class extends Event {});
  return {
    history: window.history,
    route: () => parseRoute(window.location.pathname, window.location.search),
    render: () => renderToStaticMarkup(createElement(App))
  };
}

it("lets a loaded experiment's game drive the dashboard header, navigation and history", () => {
  const tab = browser(`/env/${envId}/games/classic/arena`);
  const classicEval = `/env/${envId}/eval?variant=classic`;
  expect(tab.render()).toContain(`href="${classicEval}"`);
  navigateTo(classicEval);
  // EvalTab reports that this environment's experiment is Tactical Fog.
  const target = experimentEvalPath(tab.route(), "tactical-fog");
  expect(target).toBe(`/env/${envId}/eval?variant=tactical-fog`);
  replaceTo(target!);
  const dashboard = tab.render();
  expect(dashboard).toMatch(/<h1>Tactical Fog 2v2/);
  expect(dashboard).toContain(`href="/env/${envId}/games/tactical-fog/arena"`);
  expect(dashboard).not.toContain("/games/classic/");
  expect(experimentEvalPath(tab.route(), "tactical-fog")).toBeNull();

  tab.history.back();
  expect(tab.route()).toMatchObject({ tab: "arena", variant: "classic" });
  tab.history.forward();
  expect(tab.route()).toMatchObject({ tab: "eval", variant: "tactical-fog" });

  expect(experimentEvalPath(parseRoute(`/env/${envId}/eval`, ""), "classic")).toBe(classicEval);
  expect(experimentEvalPath(parseRoute(`/console/${"b".repeat(64)}`, ""), "classic")).toBeNull();
});

it("does not offer public guides or empty prompts while a private scope loads", () => {
  const root = `/env/${envId}/games/tactical-fog`;
  const prompts = page(`${root}/prompts`);
  expect(prompts).toContain(`href="/api${root}/llms.txt"`);
  expect(prompts).toContain(`href="/api${root}/llms-iterate.txt"`);
  expect(prompts).toMatch(/<button[^>]*disabled[^>]*>Copy Initial Prompt/);
  expect(prompts).toMatch(/<button[^>]*disabled[^>]*>Copy Iterate Prompt/);
  expect(page(`${root}/submit`)).toMatch(/<button[^>]*disabled[^>]*>Copy R1 Prompt/);
});

it("uses the same private namespace for Submit examples and autonomous iteration, unlike public prompts", () => {
  const submit = page(`/env/${envId}/games/classic/submit`);
  expect(submit).toContain(`/api/env/${envId}/games/classic/llms.txt`);
  expect(submit).toContain(`/api/env/${envId}/strategies/validate`);
  expect(submit).not.toContain("/api/strategies");
  const prompts = (scope: string) => {
    const root = `/env/${scope}/games/classic`;
    vi.stubGlobal("window", { location: new URL(`${root}/prompts`, "https://arena.test") });
    return renderToStaticMarkup(createElement(PromptsTab, {
      variant: "classic", prompts: [], tournaments: [], strategies: [{ ...strategy("A"), envId: scope }],
      activeInitialVersion: "20261201-010000", activeIterateVersion: "20261201-020000",
      llmsTxtUrl: `/api${root}/llms.txt`, llmsIterateTxtUrl: `/api${root}/llms-iterate.txt`,
      bootstrapPrompt: `Read /api${root}/llms.txt first.`, onPromptsChanged: () => {}
    }));
  };
  const privateGuide = prompts(envId);
  expect(privateGuide).toContain(`/api/env/${envId}/strategies/A/analysis`);
  expect(privateGuide).toContain("./strategy.js");
  expect(privateGuide).not.toMatch(/subfolder|confirm .*with me/i);
  // A manual copy is not a Runner job: missing parent code or metadata must stop the agent.
  expect(privateGuide).toMatch(/ask the owner for it and do not submit/);
  expect(privateGuide).not.toMatch(/submit directly|without waiting/i);
  expect(prompts("public")).toMatch(/confirm .*with me/i);
});

it("explains hidden custom source and requires fresh code when loading a blind strategy", () => {
  const location = new URL(`https://arena.test/env/${envId}/games/classic/submit?strategy=hidden`);
  vi.stubGlobal("window", { location });
  const hidden = strategy("hidden");
  hidden.code = "";
  hidden.validation = { metrics: { avgTickMs: 1 } } as StrategyRecord["validation"];
  const submit = renderToStaticMarkup(createElement(SubmitTab, {
    variant: "classic", initialStrategyId: hidden.id, strategies: [hidden], tournaments: [], prompts: [],
    spec: { envId, gameVariant: "classic", blindMode: true, starterTemplate: "Example code" } as ApiSpec,
    onStrategiesChanged: () => {}, isCurrent: () => true
  }));
  expect(submit).toMatch(/source code is hidden in blind mode/i);
  expect(submit).not.toContain("Example code");
  expect(submit).toMatch(/<button[^>]*disabled[^>]*>Validate &amp; Submit Strategy/);
});

it("counts current tournament entrants without promising local execution below the match threshold", () => {
  const view = (strategies: StrategyRecord[]) => renderToStaticMarkup(createElement(TournamentTab, {
    variant: "classic", strategies, tournaments: [], onTournamentCreated: () => {}, isCurrent: () => true,
    computeStatus: { remoteOnline: true, workers: [], heavyThreshold: 10, heavyCpuSecThreshold: 4 }
  }));
  expect(view([])).toMatch(/<button[^>]*disabled[^>]*>Run Tournament/);
  const cup = view([strategy("A"), strategy("B")]);
  expect(cup).toContain("2 selected");
  expect(cup).toContain("Est. 6 matches");
  expect(cup).not.toContain("→ local");
  expect(cup).toMatch(/more than 10 matches or at least 4 CPU seconds/i);
  // Until the spec grants more, the field stays at the public cap.
  const roster = Array.from({ length: 30 }, (_, i) => strategy(`S${i}`));
  expect(view(roster)).toContain("10 selected) · Choose 2–10");
  // An operator in a private environment may pick 48, but the pre-checked cup stays at 10.
  const operator = renderToStaticMarkup(createElement(TournamentTab, {
    variant: "classic", strategies: roster, tournaments: [], onTournamentCreated: () => {}, isCurrent: () => true,
    computeStatus: null, maxStrategies: 48
  }));
  expect(operator).toContain("10 selected) · Choose 2–48");
  expect(operator).toContain("Select All Custom (30)");
});

it("keeps past tournaments available while another tournament's details are loading", () => {
  const tournaments = ["Spring", "Summer"].map((name): TournamentSummary => ({
    id: name, name, envId, gameVariant: "classic", status: "completed", standings: [],
    totalMatches: 2, completedMatches: 2, computeTarget: "local", mode: "1v1", strategyIds: ["A", "B"],
    seeds: [1], swapSeats: true, matrix: {}, matchIds: ["one", "two"], createdAt: "2026-12-01T00:00:00Z"
  }));
  const view = renderToStaticMarkup(createElement(TournamentTab, {
    variant: "classic", strategies: [], tournaments, initialTournamentId: "Spring", computeStatus: null,
    onTournamentCreated: () => {}, isCurrent: () => true
  }));
  expect(view).toContain("Past Tournaments (2)");
  expect(view).toContain("Summer");
});

it("reserves each strategy for one seat and blocks a duel with only one entrant", () => {
  const view = (strategies: StrategyRecord[]) => renderToStaticMarkup(createElement(ArenaTab, {
    variant: "classic", strategies, matches: [], activeMatchId: null, activeReplay: null,
    loadingReplay: false, replayError: null, isCurrent: () => true,
    onRetryReplay: () => {}, onSelectReplay: () => {}, onMatchCreated: () => {}
  }));
  expect(view([strategy("A")])).toMatch(/<button[^>]*disabled[^>]*>Run Match/);
  const duel = view([strategy("A"), strategy("B")]);
  expect(duel).toMatch(/<option[^>]*selected[^>]*>A .*?<option[^>]*disabled[^>]*>B /);
  expect(duel).toMatch(/<option[^>]*disabled[^>]*>A .*?<option[^>]*selected[^>]*>B /);
});

it("opens the bookmarked console directly and estimates R2+ with every previous-round strategy seated", () => {
  const console = page(`/console/${"b".repeat(64)}`);
  expect(console).toContain("Auto Eval Private Console");
  expect(console).toContain("5/24 competitors");
  // 60 feedback games per strategy: 8 seeds for R1's 5 entries, 4 for R2's 10; the last round has none.
  expect(console).toContain("Feedback R1: 160 games (8 seeds per pair) · R2: 360 games (4 seeds) · R3: none");
  // 240 final games over 14 opponents: 9 seeds per pair, 810 games during R2 and R3, 1080 after.
  expect(console).toContain("Final: 9 fresh seeds per pair, 1890 games (810 during later rounds, 1080 after the last) · Total: 2410 games");
  expect(console).toContain("R2+ also seats every strategy from the previous round, so each child plays its own parent.");
  expect(console).toMatch(/<button[^>]*disabled[^>]*>Waiting for Host Eval Runner/);
  expect(console).not.toMatch(/\p{Script=Han}/u);
});

it("allows 48 entries per tournament and doubles them from R2 in caps and estimates", () => {
  expect(MAX_TOURNAMENT_STRATEGIES).toBe(48);
  expect([1, 2, 5].map(maxEvalCompetitors)).toEqual([48, 24, 24]);
  expect(evalRoundMatches(24, 4, true, 1)).toBe(2208);
  expect(evalRoundMatches(24, 4, true, 2)).toBe(9024);
  expect(evalRoundMatches(3, 1, false, 3)).toBe(15);
});

it("keeps public and anonymous tournaments at the old field and caps their games", () => {
  expect(tournamentLimits("public", true)).toEqual({ maxStrategies: 10, maxGames: 2000 });
  expect(tournamentLimits(envId, false)).toEqual({ maxStrategies: 10, maxGames: 2000 });
  expect(tournamentLimits(envId, true)).toEqual({ maxStrategies: 48, maxGames: null });
  // Requests are clamped to 10 seeds, so 10 entries already bound a public cup at 900 games.
  expect(tournamentGames(10, 10, true, "1v1")).toBe(900);
  expect(tournamentGames(4, 10, true, "ffa")).toBe(40);
});

it("marks carried entries, orders feedback by mean score and gives each child its score change over its parent", () => {
  const entry = (strategyId: string, iterationRound: number, rating: number, wins: number, parentStrategyId: string | null = null): RatingEntry => ({
    strategyId, name: strategyId, version: "20261201-010000", model: "m", promptVersion: "p", iterationRound,
    parentStrategyId, ratingDelta: null, isBuiltin: false, rating, wins, draws: 0, losses: 8 - wins, games: 8, score: wins / 8,
    winRate: (wins / 8) * 100, kills: 0, faults: 0
  });
  // The carried parent outranks its own child.
  const standings = [entry("a-R1", 1, 1040, 6), entry("a-R2", 2, 1010, 4, "a-R1"), entry("b-R2", 2, 990, 3, "b-R1"), entry("b-R1", 1, 960, 1)];
  const tour = { id: "tour-2", envId, standings, completedMatches: 12, totalMatches: 12, status: "completed" } as TournamentSummary;
  const task = (strategyId: string) => ({ strategyId, status: "submitted", summary: `Submitted ${strategyId}`, error: null });
  const rounds = [1, 2].map((round) => ({ round, tasks: ["a", "b"].map((k) => task(`${k}-R${round}`)) })) as unknown as EvalRoundSummary[];

  const html = renderToStaticMarkup(createElement(EvalRoundStandings, { round: 2, tour, rounds, strategies: [] }));
  expect(html.match(/carried · R1/g)).toHaveLength(2);
  expect(html).toMatch(/a-R1<\/strong> <span[^>]*>carried · R1/);
  expect(html).toMatch(/a-R2<\/strong> <span[^>]*>R2</);
  expect(html).toContain(`title="${SCORE_DELTA_HINT}">Child − Parent</th>`);
  // Score leads and orders the table; BT follows as a companion column.
  expect(html).toMatch(/<th[^>]*>Score<\/th><th[^>]*>Child − Parent<\/th><th>W-D-L<\/th><th[^>]*>BT<\/th>/);
  expect(html).toMatch(/>-0\.250<\/span>[\s\S]*>\+0\.250<\/span>/);

  const own = renderToStaticMarkup(createElement(TaskResult, { task: rounds[1].tasks[0], standings }));
  expect(own).toContain("score 0.500 · #2/4");
  expect(own).toContain("-0.250 vs parent");
  expect(own).toContain("Submitted a-R2");
  expect(own).not.toContain("1040");
  expect(renderToStaticMarkup(createElement(TaskResult, { task: { strategyId: null, error: null, summary: "" }, fallback: "—" }))).toBe("—");
  // A live tournament has not reached this strategy yet: no prior-only rank or rating.
  const waiting = standings.map((s) => (s.strategyId === "a-R2" ? { ...s, wins: 0, losses: 0, games: 0, rank: undefined } : s));
  const unplayed = renderToStaticMarkup(createElement(TaskResult, { task: rounds[1].tasks[0], standings: waiting }));
  expect(unplayed).toContain("Not played yet");
  expect(unplayed).not.toContain("BT");

  expect(standings.map((s) => isCarried(tour, s))).toEqual([true, false, false, true]);
  expect(standings.map((s) => isCarried({ ...tour, envId: "public" }, s))).toEqual([false, false, false, false]);
});

function selectedValues(html: string) {
  return [...html.matchAll(/<option\b(?=[^>]*\bselected\b)[^>]*\bvalue="([^"]*)"/g)].map(m => m[1]);
}

function buttonDisabled(html: string, label: RegExp) {
  const button = [...html.matchAll(/<button\b([^>]*)>(.*?)<\/button>/gs)].find(m => label.test(m[2].replace(/<[^>]*>/g, "")));
  if (!button) throw new Error(`Missing button: ${label}`);
  return /\bdisabled\b/.test(button[1]);
}

it("offers Execution Runner only in the private Console and starts on Cloud", () => {
  const portal = page(`/console/${"b".repeat(64)}`);
  expect(selectedValues(portal)).toContain("cloud");
  expect(portal).toContain('value="local"');
  expect(selectedValues(page("/env/public/eval"))).not.toContain("cloud");
});

const offline = { online: false, runner: null };
const desk = {
  ...offline,
  runners: {
    cloud: offline,
    local: {
      online: true,
      runner: {
        runnerId: "desk", hostname: "wsl", busy: false, activeEvalId: null, lastSeenAt: "2026-12-19T12:00:00Z",
        clis: ["claude", "pi", "codex"], models: ["fixture-claude", "fixture-pi-chat"],
        modelClis: { "fixture-claude": ["claude"], "fixture-pi-chat": ["pi"] }
      }
    }
  },
  experiments: []
} satisfies EvalConsoleStatus;

function consoleView(status: EvalConsoleStatus, executionTarget: "cloud" | "local") {
  return renderToStaticMarkup(createElement(EvalConsole, {
    status, executionTarget, onTargetChange: () => {}, onLaunch: async () => {}
  }));
}

it("offers a launchable Local matrix from its own catalog even with Cloud offline", () => {
  const portal = consoleView(desk, "local");
  expect(portal).toMatch(/Cloud[^<]*Offline/);
  expect(portal).toMatch(/Local[^<]*Online[^<]*Idle/);
  expect(selectedValues(portal)).toEqual(expect.arrayContaining(["local", "fixture-claude", "fixture-pi-chat"]));
  expect(portal.match(/<option\b[^>]*\bvalue="fixture-/g)).toHaveLength(2);
  expect(portal).not.toMatch(/value="codex"|gemini-4-neon|gpt-6\.3-astra/);
  expect(buttonDisabled(portal, /Launch/)).toBe(false);
});

it("offers compatible Pi profiles from the selected Runner only, without profiling seats by default", () => {
  const piCatalog: EvalPiCatalog = {
    imageId: "cloud-image", piVersion: "0.52.1", magicVersion: "2.1.4",
    profiles: ["bare-v1", "magic-memory-v1", "magic-astra-v1"]
  };
  const cloud = { online: true, runner: {
    ...desk.runners.local.runner, runnerId: "vm", clis: ["pi", "codex", "copilot", "antigravity"],
    models: ["gpt-6.3-astra", "gemini-4-neon"], piCatalog,
    modelClis: { "gpt-6.3-astra": ["pi", "codex"], "gemini-4-neon": ["pi", "copilot", "antigravity"] }
  } } satisfies Pick<EvalConsoleStatus, "online" | "runner">;
  const local = { online: true, runner: {
    ...desk.runners.local.runner, piCatalog: { ...piCatalog, imageId: "desk-image", profiles: ["magic-memory-v1"] }
  } } satisfies Pick<EvalConsoleStatus, "online" | "runner">;
  const status = { ...cloud, runners: { cloud, local }, experiments: [] };
  const profiles = (html: string) => [...html.matchAll(/<select\b[^>]*aria-label="Pi profile[^"]*"[^>]*>(.*?)<\/select>/gs)]
    .map(([, options]) => {
      expect(selectedValues(options)).toEqual([""]);
      return [...options.matchAll(/<option\b[^>]*\bvalue="([^"]*)"/g)].map(([, id]) => id);
    });
  expect(profiles(consoleView(status, "cloud"))).toEqual([
    ["", "bare-v1", "magic-memory-v1", "magic-astra-v1"],
    ["", "bare-v1", "magic-memory-v1"]
  ]);
  expect(profiles(consoleView(status, "local"))).toEqual([["", "magic-memory-v1"]]);
  expect(profiles(consoleView(desk, "local"))).toEqual([]);
  const noModelMap = consoleView({ ...cloud, runner: { ...cloud.runner, modelClis: undefined }, experiments: [] }, "cloud");
  expect(profiles(noModelMap)).toEqual([]);
  expect(buttonDisabled(noModelMap, /Launch/)).toBe(false);
});

it("says before launch when the sandboxes' memory cannot fit the target Runner's host", () => {
  const fit = (memoryGb: number, concurrency: number, memory: EvalRunnerMemory) =>
    sandboxMemoryFit(memoryGb, concurrency, memory);
  expect(fit(4, 8, { totalGb: 31, availableGb: 21, reserveGb: 2 })).toEqual({
    level: "wait",
    message: "8 × 4 GB + 2 GB reserve is 34 GB, more than the Runner's 31 GB: " +
      "a sandbox launches only while the running ones leave room for it."
  });
  expect(fit(4, 7, { totalGb: 31, availableGb: 21, reserveGb: 2 })).toBeNull();
  // At the default limit, 8 sandboxes start at once on the 31 GB Local Runner.
  expect(fit(DEFAULT_SANDBOX_MEMORY_GB, 8, { totalGb: 31, availableGb: 27, reserveGb: 2 })).toBeNull();
  expect(fit(4, 2, { totalGb: 7.7, availableGb: 5.8, reserveGb: 2 })).toEqual({
    level: "wait",
    message: "The Runner has 5.8 GB available now, less than one 4 GB sandbox plus its 2 GB reserve: " +
      "launches wait until memory frees up."
  });
  expect(fit(16, 1, { totalGb: 7.7, reserveGb: 1 })?.level).toBe("never");
  expect(sandboxMemoryFit(16, 1, null)).toBeNull();

  const withMemory = (memory?: EvalRunnerMemory) => {
    const local = { online: true, runner: { ...desk.runners.local.runner, memory } };
    return consoleView({ ...desk, runners: { ...desk.runners, local } }, "local");
  };
  // The form starts at 2 parallel 3 GB sandboxes.
  expect(withMemory()).not.toMatch(/alert-(warn|err)/);
  expect(withMemory({ totalGb: 31, availableGb: 20, reserveGb: 2 })).not.toMatch(/alert-(warn|err)/);
  expect(withMemory({ totalGb: 7.7, availableGb: 5.8, reserveGb: 2 })).toMatch(/alert-warn[^>]*>2 × 3 GB \+ 2 GB reserve is 8 GB/);
  expect(withMemory({ totalGb: 7.7, availableGb: 4.5, reserveGb: 2 })).toMatch(/alert-warn[^>]*>The Runner has 4\.5 GB available now/);
  expect(withMemory({ totalGb: 4, availableGb: 3, reserveGb: 2 })).toMatch(/alert-err[^>]*>A 3 GB sandbox plus the Runner&#x27;s 2 GB reserve never fits/);
});

it("starts every competitor at once by default and offers up to one sandbox per competitor", () => {
  const parallel = (markup: string, id: string) => [...(new RegExp(`<select id="${id}"[^>]*>(.*?)</select>`).exec(markup)?.[1] ?? "")
    .matchAll(/<option value="(\d+)"( selected="")?/g)].map(([, n, selected]) => `${n}${selected ? "*" : ""}`);
  // The Local console's catalog yields two competitors.
  const launch = consoleView(desk, "local");
  expect(parallel(launch, "eval-parallel")).toEqual(["1", "2*"]);
  expect(launch).toContain("2 parallel (all at once)");
  const competitors = [..."ABCDEFGH"].map(key => ({ key, cli: "pi" as const, model: key }));
  const controls = renderToStaticMarkup(createElement(EvalRunControls, {
    experiment: { status: "paused", concurrency: 2, competitors }, onAction: () => {}, pending: false
  }));
  expect(parallel(controls, "resume-concurrency")).toEqual(["1", "2*", "3", "4", "5", "6", "7", "8"]);
  const progress = (status: EvalExperimentRecord["status"]) => renderToStaticMarkup(createElement(EvalExperimentControls, {
    experiment: { ...localExperiment, status, concurrency: 8, liveSandboxes: 3 },
    runnerStatus: ready, pending: false, amount: "", onAmountChange: () => {}
  }));
  expect(progress("running")).toContain("Live sandboxes: 3 of 8");
  expect(progress("paused")).not.toContain("Live sandboxes");
});

it("blocks an unavailable or catalog-less Local selection instead of falling back to a busy Cloud Runner", () => {
  const cloud = { online: true, runner: {
    ...desk.runners.local.runner, runnerId: "vm", hostname: "vm", busy: true, activeEvalId: "eval-cloud",
    clis: ["pi"], models: ["cloud-only"], modelClis: { "cloud-only": ["pi" as const] }
  } };
  const missingCatalog = { online: true, runner: { ...desk.runners.local.runner, modelClis: undefined } };
  const view = (local?: typeof offline | typeof missingCatalog) =>
    consoleView({ ...cloud, runners: { cloud, local }, experiments: [] }, "local");
  for (const portal of [view(), view(offline), view(missingCatalog)]) {
    expect(portal).toMatch(/Cloud[^<]*Online[^<]*Busy/);
    expect(portal).not.toContain("cloud-only");
    expect(buttonDisabled(portal, /Waiting|Launch/)).toBe(true);
  }
  expect(view()).toMatch(/<option\b(?=[^>]*value="local")(?=[^>]*disabled)/);
  expect(selectedValues(view(offline))).toContain("local");
  expect(selectedValues(view(missingCatalog))).toContain("local");
  expect(buttonDisabled(consoleView(desk, "cloud"), /Waiting|Launch/)).toBe(true);
});

const localExperiment: EvalExperimentRecord = {
  id: "eval-4060560e-30bb-4228-b855-80f70bb5895a", envId, executionTarget: "local", targetRunnerId: "desk",
  gameVariant: "classic", name: "Desk trial", status: "queued", currentRound: 1, totalRounds: 2,
  seedCount: 5, swapSeats: true, concurrency: 2, timeoutSec: 0, totalCostUsd: 10, maxTotalCostUsd: 10,
  competitors: [{ key: "one", cli: "claude", model: "fixture-claude" }, { key: "two", cli: "pi", model: "fixture-pi-chat" }],
  rounds: [], runnerId: null, errorMessage: null, createdAt: "2026-12-19T12:00:00Z", updatedAt: "2026-12-19T12:00:00Z"
};
const ready = { online: true, busy: false, providersReady: true };

function progress(experiment: EvalExperimentRecord, runnerStatus = ready, operator = true) {
  return renderToStaticMarkup(createElement(EvalExperimentControls, {
    experiment, runnerStatus, pending: false, onAction: operator ? () => {} : undefined,
    amount: "3", onAmountChange: () => {}
  }));
}

it("shows pinned targets and the WSL approval command only to operators of queued Local work", () => {
  const legacy = { ...localExperiment, id: "eval-old", name: "Older trial", executionTarget: undefined, targetRunnerId: undefined };
  const list = consoleView({ ...desk, experiments: [localExperiment, legacy] }, "cloud");
  expect(list).toMatch(/Desk trial.*Execution Runner: Local/);
  expect(list).toMatch(/Older trial.*Execution Runner: Cloud/);
  const queued = progress(localExperiment);
  expect(queued).toMatch(/Local[^<]*desk/);
  expect(queued).toMatch(/Online.*Idle.*Providers ready/);
  expect(queued).toMatch(/Waiting for local approval.*WSL/i);
  expect(queued).toContain(`~/.local/bin/tank-local approve ${localExperiment.id}`);
  expect(queued).not.toContain(envId);
  expect(progress({ ...localExperiment, status: "running" })).not.toContain("tank-local approve");
  expect(progress(legacy)).toContain("Execution Runner: Cloud");
  expect(progress(legacy)).not.toContain("tank-local approve");
  expect(progress(localExperiment, ready, false)).not.toMatch(/<button|<select|tank-local approve/);
});

it("requires the original Local Runner with fresh providers for every resume, including a valid top-up", () => {
  for (const status of ["paused", "awaiting_provider", "awaiting_budget"] as const) {
    const experiment = { ...localExperiment, status };
    for (const unavailable of [{ ...ready, online: false }, { ...ready, providersReady: false }]) {
      const controls = progress(experiment, unavailable);
      expect(buttonDisabled(controls, /resume/i)).toBe(true);
      expect(buttonDisabled(controls, /Cancel/)).toBe(false);
      expect(controls).toMatch(/<button\b[^>]*>[^<]*CPU limit/i);
    }
    expect(buttonDisabled(progress(experiment), /resume/i)).toBe(false);
    expect(progress(experiment, ready, false)).not.toMatch(/<button|<input|<select/);
    expect(progress(experiment)).not.toContain("tank-local approve");
  }
});

it("posts the selected target to the private Console and never sends Local work through the passcode trigger", async () => {
  const token = "b".repeat(64);
  const requests: Array<[string, string | undefined, unknown]> = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    requests.push([url, init.method, JSON.parse(String(init.body))]);
    return Response.json({ experiment: localExperiment });
  });
  const input = {
    executionTarget: "local" as const, gameVariant: "classic" as const, totalRounds: 2, feedbackGamesPerStrategy: 60,
    finalGamesPerStrategy: 240, swapSeats: true, concurrency: 2, sandboxCpus: 1, timeoutSec: 0, maxTotalCostUsd: 10,
    competitors: localExperiment.competitors
  };
  await api.createConsoleExperiment(token, input);
  await expect(api.createEvalExperiment(input, "passcode")).rejects.toThrow(/private Console/i);
  expect(requests).toEqual([[`/api/console/${token}/experiments`, "POST", expect.objectContaining({
    executionTarget: "local", concurrency: 2, sandboxCpus: 1, maxTotalCostUsd: 10
  })]]);
});

it("explains the AI start threshold before launch and keeps seed choices short", () => {
  const portal = page(`/console/${"b".repeat(64)}`);
  expect(portal).toContain("Start threshold (USD)");
  expect(portal).toMatch(/running AI tasks finish and can exceed the threshold/i);
  expect(portal).toMatch(/<option[^>]*value="60"[^>]*selected[^>]*>60 games/);
  expect(portal).toMatch(/<option[^>]*value="240"[^>]*selected[^>]*>240 games/);
  expect(portal).not.toContain("Cost Cap");
});

it("keeps selected model names visible without offering a launch before runner status is current", () => {
  const portal = page(`/console/${"b".repeat(64)}`);
  expect(portal).toMatch(/<option[^>]*disabled[^>]*>gemini-4-neon/);
  expect(portal).toMatch(/<option[^>]*disabled[^>]*>gpt-6\.3-astra/);
  expect(portal).toMatch(/<button[^>]*disabled[^>]*>Waiting for Host Eval Runner/);
});

it("resumes the paused environment against the threshold the operator saw", async () => {
  const token = "b".repeat(64);
  vi.stubGlobal("fetch", async (url: string, request: RequestInit) => {
    expect(url).toBe(`/api/console/${token}/env/${envId}/resume`);
    expect(request.method).toBe("POST");
    expect(JSON.parse(String(request.body))).toEqual({ additionalUsd: 3.25, expectedBudgetUsd: 12 });
    return Response.json({ ok: true, experiment: { envId, status: "queued", maxTotalCostUsd: 15.25 } });
  });
  const result = await api.resumeConsoleExperiment(token, { envId, maxTotalCostUsd: 12 }, 3.25);
  expect(result.experiment.status).toBe("queued");
});

it("lets only operators resume queued AI work above known spend, even with unknown costs", () => {
  const budget = (amount: string, operator = true, totalCostUsd = 12.25) => renderToStaticMarkup(createElement(EvalBudget, {
    experiment: { status: "awaiting_budget", maxTotalCostUsd: 10, totalCostUsd, costIncomplete: true },
    amount, onAmountChange: () => {}, onAction: operator ? () => {} : undefined, pending: false
  }));
  const paused = budget("2.26");
  expect(paused).toContain("Overage: $2.25");
  expect(paused).toMatch(/only queued AI tasks resume/i);
  expect(paused).toMatch(/unknown.*known subtotal/i);
  expect(paused).toContain("Add budget &amp; resume");
  expect(paused).toContain("Cancel");
  const blocked = /<button[^>]*disabled[^>]*>Add budget &amp; resume/;
  expect(paused).not.toMatch(blocked);
  expect(budget("2.25")).toMatch(blocked);
  expect(budget("2.250000001")).toMatch(blocked);
  expect(budget("502.26")).toMatch(blocked);
  expect(budget("501", true, 510)).not.toMatch(blocked);
  expect(budget("500")).not.toMatch(blocked);
  expect(budget("2.26", false)).not.toMatch(/<button|<input/);
});

it("offers pause and adjustable resume to operators only, never resume while stopping", async () => {
  const controls = (status: "queued" | "running" | "pausing" | "paused", operator = true) =>
    renderToStaticMarkup(createElement(EvalRunControls, {
      experiment: { status, concurrency: 4 }, pending: false, onAction: operator ? () => {} : undefined
    }));
  expect(controls("queued")).toContain("Pause experiment");
  expect(controls("running")).toContain("Pause experiment");
  expect(controls("pausing")).toContain("Stopping");
  expect(controls("pausing")).not.toContain("Resume experiment");
  expect(controls("paused")).toContain("Resume experiment");
  expect(controls("paused")).toMatch(/<option value="4" selected/);
  expect(controls("paused", false)).not.toMatch(/<button|<select/);
  expect(controls("running", false)).not.toMatch(/<button|<select/);
  expect(controls("running")).toContain("CPU per sandbox");
  const pending = renderToStaticMarkup(createElement(EvalRunControls, {
    experiment: { status: "running", concurrency: 2, sandboxCpus: 0.5, cpuStatus: "pending" },
    onAction: () => {}, pending: false
  }));
  expect(pending).toContain("Waiting for Runner");
  expect(pending).toContain("1 vCPU total");

  const requests: Array<[string, string | undefined, unknown]> = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    requests.push([url, init.method, init.body ? JSON.parse(String(init.body)) : null]);
    return Response.json({ ok: true, experiment: { envId } });
  });
  const token = "b".repeat(64);
  await api.updateConsoleCpu(token, envId, 0.5, 2);
  await api.pauseConsoleExperiment(token, envId);
  await api.resumeConsoleExperiment(token, { envId, maxTotalCostUsd: 5 }, { expectedUpdatedAt: "paused", concurrency: 1 });
  const path = `/api/console/${token}/env/${envId}`;
  expect(requests).toEqual([
    [`${path}/cpu`, "POST", { sandboxCpus: 0.5, expectedRevision: 2 }],
    [`${path}/pause`, "POST", null],
    [`${path}/resume`, "POST", { expectedUpdatedAt: "paused", concurrency: 1 }]
  ]);
});

it("blocks Cloud pause and budget resumes until the pinned Pi image is ready", () => {
  const piCatalog: EvalPiCatalog = {
    imageId: "pinned", piVersion: "1.10.0", magicVersion: "0.49.153", profiles: ["bare-v1"]
  };
  for (const providersReady of [false, true]) {
    const props = { onAction: () => {}, pending: false, providersReady };
    const pause = renderToStaticMarkup(createElement(EvalRunControls, {
      ...props, experiment: { executionTarget: "cloud", status: "paused", concurrency: 2, piCatalog }
    }));
    const budget = renderToStaticMarkup(createElement(EvalBudget, {
      ...props, amount: "5", onAmountChange: () => {},
      experiment: { executionTarget: "cloud", status: "awaiting_budget", maxTotalCostUsd: 5, totalCostUsd: 5, piCatalog }
    }));
    expect(buttonDisabled(pause, /resume/i)).toBe(!providersReady);
    expect(buttonDisabled(budget, /resume/i)).toBe(!providersReady);
  }
});

it("requires operator action and available models for a provider resume, without a top-up", async () => {
  const pause = (providersReady: boolean, operator = true) => renderToStaticMarkup(createElement(EvalRunControls, {
    experiment: { status: "awaiting_provider", concurrency: 2, unavailableModels: ["B"] },
    onAction: operator ? () => {} : undefined, pending: false, providersReady
  }));
  expect(pause(true)).toContain("Parallel sandboxes on resume");
  expect(pause(false)).toMatch(/<button[^>]*disabled[^>]*>Resume experiment/);
  expect(pause(true)).toMatch(/<button(?![^>]*disabled)[^>]*>Resume experiment/);
  expect(pause(true)).not.toContain("Additional budget");
  expect(pause(true, false)).not.toContain("<button");
  vi.stubGlobal("fetch", async (_url: string, request: RequestInit) => {
    expect(JSON.parse(String(request.body))).toEqual({ expectedUpdatedAt: "pause-1" });
    return Response.json({ ok: true, experiment: { envId, status: "queued" } });
  });
  await api.resumeConsoleExperiment("b".repeat(64), { envId, maxTotalCostUsd: 5 }, { expectedUpdatedAt: "pause-1" });
});

it("opens Classic and Tactical replays paused at the start with a manual Play button", () => {
  const replay = {
    seed: 7, totalTicks: 10, participants: [], rules: { dt: 0.05 },
    arena: { width: 800, height: 600 }, outcome: "draw",
    frames: [0, 10].map((tick) => ({ tick, tanks: [], shells: [], events: [] })),
    tacticalArena: { cols: 2, rows: 2 }, tacticalRules: { dt: 0.05 },
    tacticalFrames: [0, 10].map((tick) => ({
      tick, exploredCells: [[], []], tanks: [], shells: [], events: []
    }))
  } as unknown as MatchReplay;
  for (const component of [ArenaCanvas, TacticalCanvas]) {
    const html = renderToStaticMarkup(createElement(component, { replay }));
    expect(html).toMatch(/<button[^>]*>Play<\/button>/);
    expect(html).not.toMatch(/<button[^>]*>Pause<\/button>/);
    expect(html).toMatch(/aria-label="Replay position"[^>]*value="0"/);
    expect(html).toContain("0.0s / 0.5s");
  }
});

it("shows English replay controls and attributes a zone elimination to the zone, not a player", () => {
  const replay = {
    seed: 7, totalTicks: 1600, participants: [{ seat: 0, name: "A" }], rules: { dt: 0.05 },
    arena: { width: 800, height: 600 }, winnerSeat: null, winnerStrategyId: null, outcome: "draw",
    frames: [{ tick: 1600, tanks: [], events: [
      { type: "kill", tick: 1600, killerId: 0, victimId: 0, cause: "zone", selfKill: false, ricochet: false, x: 10, y: 10 }
    ] }],
    tacticalArena: { cols: 2, rows: 2 }, tacticalRules: { dt: 0.05 },
    tacticalFrames: [{ tick: 1, exploredCells: [[1], [2]], tanks: [], events: [] }]
  } as unknown as MatchReplay;
  const classic = renderToStaticMarkup(createElement(ArenaCanvas, { replay }));
  const tactical = renderToStaticMarkup(createElement(TacticalCanvas, { replay }));
  expect(classic).toMatch(/outside the safe zone/i);
  expect(classic).not.toMatch(/itself|reflected shell|A<\/strong> eliminated/);
  expect(tactical).toContain("Explored 25%");
  expect(classic + tactical).not.toMatch(/\p{Script=Han}/u);
});

it("renders the Platform Hub at / and /env/:envId with scoped game links and modal/direct Auto Eval entry", () => {
  const rootHub = page("/");
  expect(parseRoute("/", "")).toMatchObject({ tab: "hub", envId: "public", isLegacyPath: false });
  expect(rootHub).toContain("Select Environment Scope");
  expect(rootHub).toContain('href="/env/public/games/classic/arena"');
  expect(rootHub).toContain('href="/env/public/games/tactical-fog/arena"');
  expect(rootHub).toContain("<span>Auto Eval</span>");
  expect(rootHub).not.toContain('type="password"');
  expect(rootHub).not.toContain("Scope: /env/public");
  expect(rootHub).not.toMatch(/\p{Script=Han}/u);

  const privateHub = page(`/env/${envId}`);
  expect(parseRoute(`/env/${envId}`, "")).toMatchObject({ tab: "hub", envId, isLegacyPath: false });
  expect(privateHub).toContain(`href="/env/${envId}/games/classic/arena"`);
  expect(privateHub).toContain(`href="/env/${envId}/games/tactical-fog/arena"`);
  expect(privateHub).toContain(`href="/env/${envId}/eval"`);

  // Remembered console token bypasses the unlock modal and links directly into /console/:token
  const savedToken = "c".repeat(64);
  vi.stubGlobal("localStorage", { getItem: (k: string) => (k === "tank_arena_console_token" ? savedToken : null) });
  vi.stubGlobal("window", { location: new URL("/", "https://arena.test") });
  const unlockedHub = renderToStaticMarkup(createElement(App));
  expect(unlockedHub).toContain(`href="/console/${savedToken}"`);
  expect(unlockedHub).toContain("Auto Eval →");
});

it("keeps scoped game pages strictly single-game without an inline variant switcher", () => {
  const classicArena = page(`/env/${envId}/games/classic/arena`);
  expect(classicArena).not.toContain("Game Variant Switcher");
  expect(classicArena).not.toContain("Tactical Fog 2v2");
  expect(classicArena).toContain("Classic Ricochet");
  expect(classicArena).toContain('href="/"');
  expect(classicArena).toContain(`href="/env/${envId}"`);

  const fogArena = page("/env/public/games/tactical-fog/arena");
  expect(fogArena).not.toContain("Game Variant Switcher");
  expect(fogArena).not.toContain("Classic Ricochet");
  expect(fogArena).toContain("Tactical Fog 2v2");
});

it("filters and sorts replay lists by model, role, seed, and match characteristics", () => {
  const mkMatch = (overrides: Record<string, unknown>) =>
    ({
      id: "m1",
      envId: "public",
      gameVariant: "classic",
      tournamentId: null,
      seed: 101,
      mode: "1v1",
      participants: [
        { seat: 0, strategyId: "s-a", name: "Astra-R3", version: "1", model: "gpt-6.3-astra", promptVersion: "v1", color: "#c96442", alive: true, kills: 1, faults: 0, avgTickMs: 1.2, maxTickMs: 3, stalledTicks: 0 },
        { seat: 1, strategyId: "s-n", name: "Neon-R3", version: "1", model: "gemini-4-neon", promptVersion: "v1", color: "#26597a", alive: false, kills: 0, faults: 0, avgTickMs: 4.5, maxTickMs: 14, stalledTicks: 12 }
      ],
      winnerStrategyId: "s-a",
      winnerName: "Astra-R3 (1)",
      outcome: "win",
      totalTicks: 240,
      durationMs: 80,
      highlights: { ricochetKills: 1, selfKills: 0, zoneKills: 0, bounces: 18, shots: 14 },
      createdAt: "2026-12-18T00:00:00.000Z",
      ...overrides
    }) as any;

  const list = [
    mkMatch({ id: "m-blitz-ricochet" }),
    mkMatch({
      id: "m-zone-draw",
      seed: 202,
      outcome: "draw",
      winnerStrategyId: null,
      winnerName: null,
      totalTicks: 1900,
      participants: [
        { seat: 0, strategyId: "s-a", name: "Astra-R3", version: "1", model: "gpt-6.3-astra", promptVersion: "v1", color: "#c96442", alive: false, kills: 0, faults: 0, avgTickMs: 1.0, maxTickMs: 2, stalledTicks: 0 },
        { seat: 1, strategyId: "s-b", name: "Sniper", version: "1", model: "builtin", promptVersion: "v1", color: "#26597a", alive: false, kills: 0, faults: 1, avgTickMs: 1.0, maxTickMs: 2, stalledTicks: 0 }
      ],
      highlights: { ricochetKills: 0, selfKills: 1, zoneKills: 1, bounces: 4, shots: 10 }
    })
  ];

  // Multi-select model filter (All/H2H vs Any) + role
  expect(applyMatchFilters(list, { ...EMPTY_MATCH_FILTER, models: ["gemini-4-neon"] }).map((m) => m.id)).toEqual(["m-blitz-ricochet"]);
  expect(applyMatchFilters(list, { ...EMPTY_MATCH_FILTER, models: ["gpt-6.3-astra", "gemini-4-neon"], matchMode: "all" }).map((m) => m.id)).toEqual(["m-blitz-ricochet"]);
  expect(applyMatchFilters(list, { ...EMPTY_MATCH_FILTER, models: ["gemini-4-neon", "builtin"], matchMode: "any" }).map((m) => m.id)).toEqual(["m-blitz-ricochet", "m-zone-draw"]);
  expect(applyMatchFilters(list, { ...EMPTY_MATCH_FILTER, models: ["gemini-4-neon"], role: "winner" })).toHaveLength(0);
  expect(applyMatchFilters(list, { ...EMPTY_MATCH_FILTER, models: ["gpt-6.3-astra"], role: "winner" }).map((m) => m.id)).toEqual(["m-blitz-ricochet"]);
  expect(applyMatchFilters(list, { ...EMPTY_MATCH_FILTER, models: ["gpt-6.3-astra"], role: "non-winner" }).map((m) => m.id)).toEqual(["m-zone-draw"]);

  // URL query round-trip preserves unrelated params and multi-select state
  const fSample = {
    ...EMPTY_MATCH_FILTER,
    models: ["gpt-6.3-astra", "gemini-4-neon"],
    matchMode: "any" as const,
    traits: ["stalled" as const, "ricochet" as const],
    sort: "most-stalls" as const
  };
  const qs = serializeFilterToSearch(fSample, "?variant=tactical-fog");
  expect(qs).toContain("variant=tactical-fog");
  expect(qs).toContain("mm=any");
  expect(parseFilterFromSearch(qs)).toEqual(fSample);

  // H2H breakdown computes W-D-L, seat splits, and seed groups
  const h2h = computeH2HBreakdown(list, "s-a", "s-n");
  expect(h2h.rowWins).toBe(1);
  expect(h2h.colWins).toBe(0);
  expect(h2h.rowAsSeat0.wins).toBe(1);
  expect(h2h.bySeed.map((g) => g.seed)).toEqual([101]);

  // Filter by characteristics (stalled + ricochet + blitz vs self-kill + fault-dq + seed)
  expect(applyMatchFilters(list, { ...EMPTY_MATCH_FILTER, traits: ["stalled", "ricochet", "blitz"] }).map((m) => m.id)).toEqual(["m-blitz-ricochet"]);
  expect(applyMatchFilters(list, { ...EMPTY_MATCH_FILTER, traits: ["self-kill", "fault-dq", "late-zone"] }).map((m) => m.id)).toEqual(["m-zone-draw"]);
  expect(applyMatchFilters(list, { ...EMPTY_MATCH_FILTER, seed: "202" }).map((m) => m.id)).toEqual(["m-zone-draw"]);

  // Sorting
  expect(applyMatchFilters(list, { ...EMPTY_MATCH_FILTER, sort: "longest" }).map((m) => m.id)).toEqual(["m-zone-draw", "m-blitz-ricochet"]);
  expect(applyMatchFilters(list, { ...EMPTY_MATCH_FILTER, sort: "most-stalls" }).map((m) => m.id)).toEqual(["m-blitz-ricochet", "m-zone-draw"]);
  expect(applyMatchFilters(list, { ...EMPTY_MATCH_FILTER, sort: "most-bounces" }).map((m) => m.id)).toEqual(["m-blitz-ricochet", "m-zone-draw"]);

  // Facets & rendered filter bar + H2H modal stay clean English
  const facets = extractFilterFacets(list, []);
  expect(facets.models.map((m) => m.value)).toContain("gemini-4-neon");
  expect(getMatchTraitBadges(list[0]).map((b) => b.label)).toContain("Ricochet ×1");
  const html = renderToStaticMarkup(
    createElement(MatchFilterBar, {
      variant: "classic",
      matches: list,
      filteredCount: list.length,
      filter: fSample,
      onChange: () => {}
    })
  );
  expect(html).toContain("Models: 2 selected");
  expect(html).toContain("All (H2H)");
  expect(html).toContain("Ricochet Kill");
  expect(html).toContain("Thinking Stall");
  expect(html).not.toMatch(/\p{Script=Han}/u);

  const h2hHtml = renderToStaticMarkup(
    createElement(H2HModal, {
      variant: "classic",
      row: { strategyId: "s-a", name: "Astra-R3", version: "1", model: "gpt-6.3-astra", promptVersion: "v1", isBuiltin: false, parentStrategyId: null, iterationRound: 3, wins: 1, draws: 0, losses: 0, winRate: 100, rating: 1250, ratingDelta: 50, faults: 0 },
      col: { strategyId: "s-n", name: "Neon-R3", version: "1", model: "gemini-4-neon", promptVersion: "v1", isBuiltin: false, parentStrategyId: null, iterationRound: 3, wins: 0, draws: 0, losses: 1, winRate: 0, rating: 950, ratingDelta: -50, faults: 0 },
      matches: list,
      gamePath: (_v, sub) => `/env/public/games/classic/${sub || ""}`,
      onWatchMatch: () => {},
      onClose: () => {}
    })
  );
  expect(h2hHtml).toContain("Head-to-Head Breakdown");
  expect(h2hHtml).toContain("Map Seed #101");
  expect(h2hHtml).toContain("+300");
  expect(h2hHtml).not.toMatch(/\p{Script=Han}/u);

  // LiveRefreshBadge renders animated green state when active and static gray state when idle
  const liveHtml = renderToStaticMarkup(
    createElement(LiveRefreshBadge, { active: true, intervalSec: 3, lastSyncedAt: Date.UTC(2026, 11, 18, 12, 0, 0) })
  );
  expect(liveHtml).toContain("is-live");
  expect(liveHtml).toContain("live-refresh-ring");
  expect(liveHtml).toContain("Live · 3s");

  const idleHtml = renderToStaticMarkup(
    createElement(LiveRefreshBadge, { active: false, intervalSec: 3, inactiveLabel: "Finished · idle" })
  );
  expect(idleHtml).toContain("is-idle");
  expect(idleHtml).not.toContain("live-refresh-ring");
  expect(idleHtml).toContain("Finished · idle");
  expect(liveHtml + idleHtml).not.toMatch(/\p{Script=Han}/u);

  const fullCost = renderToStaticMarkup(createElement(CostDisplay, { costUsd: 4.175, costIncomplete: false }));
  expect(fullCost).toBe("$4.1750");
  const partialCost = renderToStaticMarkup(
    createElement(CostDisplay, { costUsd: 4.45, costIncomplete: true, unmeteredRequests: 2, totalRequests: 47 })
  );
  expect(partialCost).toContain("$4.4500+");
  expect(partialCost).toContain("45/47 calls (2 interrupted or unpriced)");
  const unpricedCost = renderToStaticMarkup(createElement(CostDisplay, { costUsd: 0, costIncomplete: true }));
  expect(unpricedCost).toContain("Unpriced");
  expect(unpricedCost).not.toContain("$0.0000+");

  // Adaptive duration formatting
  expect(formatDurationSec(null)).toBe("—");
  expect(formatDurationSec(0)).toBe("0s");
  expect(formatDurationSec(45)).toBe("45s");
  expect(formatDurationSec(60)).toBe("1m");
  expect(formatDurationSec(1686)).toBe("28m6s");
  expect(formatDurationSec(3600)).toBe("1h");
  expect(formatDurationSec(3665)).toBe("1h1m5s");
  expect(formatDurationSec(7205)).toBe("2h5s");
});

it("shows a running task's elapsed time as in progress and keeps a finished task's final duration", () => {
  const nowMs = Date.parse("2026-01-01T00:00:45.000Z");
  const render = (task: Parameters<typeof TaskDuration>[0]["task"]) =>
    renderToStaticMarkup(createElement(TaskDuration, { task, nowMs }));
  const running = render({ status: "coding", durationSec: null, runningSince: "2026-01-01T00:00:00.000Z" });
  expect(running).toContain("45s");
  expect(running).toContain("eval-duration-live");
  const finished = render({ status: "submitted", durationSec: 42, runningSince: "2026-01-01T00:00:00.000Z" });
  expect(finished).toContain("42s");
  expect(finished).not.toContain("eval-duration-live");
  expect(render({ status: "coding", durationSec: null })).toBe("—");
  expect(render({ status: "queued", durationSec: null })).toBe("—");
});

it("lists every attempt of a task, including one cut off with its Runner, and counts automatic resumes", async () => {
  const { AutoResumes, TaskAttempts } = await import("../web/src/components/EvalAttempts");
  const attempt = (n: number, more: object) => ({
    attempt: n, startedAt: "2026-01-01T00:00:00.000Z", endedAt: "2026-01-01T00:10:00.000Z", activeSec: 600,
    costUsd: 0.4, exitCode: 0, reason: "completed" as const, ...more
  });
  const render = (attemptLog?: ReturnType<typeof attempt>[]) => renderToStaticMarkup(createElement(TaskAttempts, { task: { attemptLog } }));
  expect(render()).toBe("");
  expect(render([attempt(1, {})])).toBe("");
  const cut = render([attempt(1, { reason: "interrupted", exitCode: null, costUsd: null })]);
  expect(cut).toContain("1 attempt</summary>");
  expect(cut).toMatch(/#1 · started .* · 10m · cost pending · interrupted<\/li>/);
  const two = render([attempt(1, { reason: "interrupted", exitCode: 143, costIncomplete: true }),
    attempt(2, { endedAt: null, activeSec: null, costUsd: null, exitCode: null, reason: null })]);
  expect(two).toContain("2 attempts</summary>");
  expect(two).toMatch(/#1 · .* · \$0\.4000\+ · interrupted \(exit 143\)<\/li><li>#2 · .* · — · cost pending · running<\/li>/);

  const resumes = (autoResumes?: number) => renderToStaticMarkup(createElement(AutoResumes, { experiment: { autoResumes } }));
  expect(resumes()).toBe("");
  expect(resumes(1)).toContain("Automatic resumes after a silent Runner: 1 of 2.");
  expect(resumes(2)).toContain("The next interruption pauses the experiment for an operator.");
});

it("offers a per-round time limit of 1-4 hours, 2 by default, and shows time used against it with the submissions", async () => {
  const portal = page(`/console/${"b".repeat(64)}`);
  expect(portal).toMatch(/<label for="eval-time-limit">Time limit per round<\/label>/);
  const options = [...portal.matchAll(/<option value="(\d+)"( selected="")?>(\d h|No limit)<\/option>/g)]
    .filter(m => ["3600", "7200", "10800", "14400", "0"].includes(m[1]));
  expect(options.map(m => [m[1], m[3], Boolean(m[2])])).toEqual([
    ["3600", "1 h", false], ["7200", "2 h", true], ["10800", "3 h", false], ["14400", "4 h", false], ["0", "No limit", false]
  ]);
  const used = renderToStaticMarkup(createElement(TaskDuration, { task: { status: "submitted", durationSec: 4500 }, limitSec: 7200 }));
  expect(used).toContain("1h15m / 2h");
  const { TaskSubmissions } = await import("../web/src/components/EvalAttempts");
  const count = (task: object) => renderToStaticMarkup(createElement(TaskSubmissions, { task }));
  expect(count({})).toBe("");
  expect(count({ submissionCount: 0 })).toContain("0 submissions");
  expect(count({ submissionCount: 3, firstSubmittedAt: "2026-01-01T00:10:00.000Z", lastSubmittedAt: "2026-01-01T01:50:00.000Z" }))
    .toContain("3 submissions");
  // While the task codes, its seats' submissions are counted live, over an earlier attempt's reconcile.
  const own = (seatId: string, submittedAt: string) => ({ seatId, submittedAt, createdAt: submittedAt });
  const live = (status: string) => renderToStaticMarkup(createElement(TaskSubmissions, {
    task: { status, seatIds: ["seat-1", "seat-2"], submissionCount: 1 },
    strategies: [own("seat-1", "2026-01-01T00:10:00.000Z"), own("seat-2", "2026-01-01T00:40:00.000Z"), own("seat-x", "2026-01-01T00:20:00.000Z")]
  }));
  expect(live("coding")).toContain("2 submissions so far");
  expect(live("submitted")).toContain("1 submission<");
});

it("hides superseded Auto Eval submissions until asked and lists unplayed entries last without a rank", () => {
  const entry = (id: string, name: string, games: number, extra: Partial<RatingEntry> = {}): RatingEntry => ({
    strategyId: id, name, version: `v-${id}`, model: "m", promptVersion: "p", iterationRound: 1, parentStrategyId: null,
    ratingDelta: null, isBuiltin: false, rating: 998, wins: 0, draws: 0, losses: games, games, score: 0, winRate: 0,
    kills: 0, faults: 0, ...extra
  });
  const standings = [
    entry("won", "Pi-A-R1", 2, { rank: 1, rating: 1100, wins: 2, losses: 0, score: 1, winRate: 100 }),
    entry("lost", "Pi-B-R1", 2, { rank: 2, rating: 900 }),
    entry("new", "Pi-C-R1", 0),
    entry("old", "Pi-A-R1", 0, { supersededBy: "won" })
  ];
  const board = renderToStaticMarkup(createElement(LeaderboardTab, {
    variant: "classic", standings, strategies: [], matrix: {}, totalMatches: 2, selectedPromptVersion: "", selectedRound: "all",
    availablePromptVersions: [], onChangeFilter: () => {}, onRefresh: () => {}
  }));
  expect(board).toContain("Show Superseded (1)");
  expect(board).not.toContain("v-old");
  // Rank and rating cells: the unplayed entry has no rank, and its rating cell is a "No games yet" dash.
  expect([...board.matchAll(/<td class="mono"><strong>([^<]+)<\/strong><\/td>/g)].map((m) => m[1]))
    .toEqual(["#1", "1100", "#2", "900", "—"]);
  expect(board).toContain('title="No games yet"');
  const [, matrix] = board.split("Global Head-to-Head Matrix");
  expect(matrix).toContain("Pi-B-R1");
  expect(matrix).not.toContain("Pi-C-R1");

  const validation = { metrics: { avgTickMs: 1 } } as StrategyRecord["validation"];
  const roster = [strategy("A"), strategy("B"), { ...strategy("old"), name: "A", version: "20261201-000000", supersededBy: "A" }]
    .map((s) => ({ ...s, validation }));
  const cup = renderToStaticMarkup(createElement(TournamentTab, {
    variant: "classic", strategies: roster, tournaments: [], onTournamentCreated: () => {}, isCurrent: () => true, computeStatus: null
  }));
  expect(cup).toContain("Show Superseded (1)");
  expect(cup).toContain("Select All Custom (2)");
  expect(cup).toContain("2 selected");
  expect(cup).not.toContain("20261201-000000");
  const arena = renderToStaticMarkup(createElement(ArenaTab, {
    variant: "classic", strategies: roster, matches: [], activeMatchId: null, activeReplay: null,
    loadingReplay: false, replayError: null, isCurrent: () => true,
    onRetryReplay: () => {}, onSelectReplay: () => {}, onMatchCreated: () => {}
  }));
  expect(arena).not.toContain("20261201-000000");
  vi.stubGlobal("window", { location: new URL(`https://arena.test/env/${envId}/games/classic/submit`) });
  const registered = renderToStaticMarkup(createElement(SubmitTab, {
    variant: "classic", strategies: roster, tournaments: [], prompts: [], spec: { envId, gameVariant: "classic" } as ApiSpec,
    onStrategiesChanged: () => {}, isCurrent: () => true
  })).split("Registered Strategies")[1];
  expect(registered).toContain("3 total");
  expect(registered).toContain("Show Superseded (1)");
  expect(registered).not.toContain("20261201-000000");
});

it("draws a tank's vision as the ground in range and in line of sight", () => {
  const at = (pts: number[]) => Array.from({ length: pts.length / 2 }, (_, i) => [pts[2 * i], pts[2 * i + 1]]);
  const dist = ([x, y]: number[]) => Math.hypot(x - 300, y - 300);
  const open = at(visionPolygon(300, 300, 360, [], [], 2));
  expect(open.length).toBe(180);
  for (const p of open) expect(dist(p)).toBeCloseTo(360, 6);
  // A wall 100 px east cuts the ground behind it.
  const wall = at(visionPolygon(300, 300, 360, [{ x1: 400, y1: 200, x2: 400, y2: 400 }], [], 2));
  expect(Math.max(...wall.filter(([, y]) => Math.abs(y - 300) < 90).map(([x]) => x))).toBeCloseTo(400, 6);
  // Smoke stops sight where a line first touches it, and a tank inside it sees nothing (rules revision 2).
  const smoke = { x: 400, y: 300, radius: 52 };
  const east = (pts: number[][]) => pts.find(([x, y]) => x > 300 && Math.abs(y - 300) < 1e-6)!;
  expect(east(at(visionPolygon(300, 300, 360, [], [smoke], 2)))[0]).toBeCloseTo(348, 6);
  expect(visionPolygon(390, 300, 360, [], [smoke], 2)).toEqual([]);
  // Revision 1 replays keep their sight: smoke blocks from outside, not the cloud a tank sits in.
  expect(east(at(visionPolygon(300, 300, 360, [], [smoke], 1)))[0]).toBeCloseTo(348, 6);
  expect(east(at(visionPolygon(390, 300, 360, [], [smoke], 1)))[0]).toBeCloseTo(750, 6);
});

it("says which games the leaderboard rates and lists provisional entries unranked", () => {
  const entry = (id: string, games: number, extra: Partial<RatingEntry> = {}): RatingEntry => ({
    strategyId: id, name: id, version: `v-${id}`, model: "m", promptVersion: "p", iterationRound: 1, parentStrategyId: null,
    ratingDelta: null, isBuiltin: false, rating: 950, wins: 0, draws: 0, losses: games, games, score: 0, winRate: 0,
    kills: 0, faults: 0, ...extra
  });
  const render = (scope: { scope: "final" | "all"; scopes: Array<"final" | "all">; minRankedGames: number }) =>
    renderToStaticMarkup(createElement(LeaderboardTab, {
      variant: "classic", standings: [entry("Pi-A-R1", 40, { rank: 1, rating: 1100 }), entry("ShadowPincer", 1, { provisional: true })],
      strategies: [], matrix: {}, totalMatches: 41, selectedPromptVersion: "", selectedRound: "all", availablePromptVersions: [],
      scope, evalPath: "/env/x/eval?variant=classic", onChangeFilter: () => {}, onRefresh: () => {}
    }));
  const final = render({ scope: "final", scopes: ["final", "all"], minRankedGames: 1 });
  expect(final).toMatch(/<option value="final" selected="">Final evaluation games<\/option>/);
  expect(final).toContain("Rates only the final evaluation");
  expect(final).toContain('href="/env/x/eval?variant=classic"');
  expect(final).not.toContain("provisional");
  const all = render({ scope: "all", scopes: ["final", "all"], minRankedGames: 20 });
  expect(all).toContain("Entries with fewer than 20 games are provisional and unranked.");
  expect(all).toContain("The official ranking is the");
  expect([...all.matchAll(/<td class="mono"><strong>([^<]+)<\/strong><\/td>/g)].map((m) => m[1])).toEqual(["#1", "1100", "—"]);
  expect(all).toContain('title="Provisional: 1 game, too few to rank"');
  // Without a final evaluation there is nothing to choose between.
  const plain = render({ scope: "all", scopes: ["all"], minRankedGames: 20 });
  expect(plain).not.toContain("Games to rate");
  expect(plain).not.toContain("official ranking");
});

it("offers a memory limit per sandbox next to the CPU limit and shows it on the run controls", () => {
  const portal = page(`/console/${"b".repeat(64)}`);
  expect(portal).toMatch(/<label for="eval-memory">Memory per sandbox<\/label>/);
  expect(portal).toMatch(/<option value="3" selected="">3 GB, no swap<\/option>/);
  const controls = renderToStaticMarkup(createElement(EvalRunControls, {
    experiment: { executionTarget: "cloud", status: "running", concurrency: 2, sandboxCpus: 1, sandboxMemoryGb: 6, cpuStatus: "applied" },
    onAction: () => {}, pending: false
  }));
  expect(controls).toContain("6 GB memory per sandbox");
});

it("offers the game's published skills per competitor, only where the Runner can mount them", () => {
  const skillCatalog = [
    { id: "fog-notes-v1", variant: "tactical-fog" as const, description: "Fog notes.", hash: "f".repeat(64), fileCount: 3 },
    { id: "classic-notes-v1", variant: "classic" as const, description: "Classic notes.", hash: "c".repeat(64), fileCount: 1 }
  ];
  const local = { ...desk.runners.local, runner: { ...desk.runners.local.runner, skillClis: ["pi" as const] } };
  const html = renderToStaticMarkup(createElement(EvalConsole, {
    status: { ...desk, runners: { ...desk.runners, local } }, executionTarget: "local", onTargetChange: () => {},
    onLaunch: async () => {}, skillCatalog
  }));
  const fields = [...html.matchAll(/<fieldset\b[^>]*aria-label="Skills for competitor (\d)"[^>]*>(.*?)<\/fieldset>/gs)];
  expect(fields.map(([, n]) => n)).toEqual(["1", "2"]);
  const [pi, claude] = fields.map(([, , body]) => body);
  expect(claude).toContain("not supported by claude on this Runner");
  expect(claude).toMatch(/<input type="checkbox"[^>]*disabled/);
  expect(pi).not.toContain("not supported");
  expect(pi).not.toMatch(/disabled/);
  expect(pi).toContain('title="Fog notes."');
  expect(html).not.toContain("classic-notes-v1");
  expect(consoleView(desk, "local")).not.toContain("<fieldset");
});

it("shows a seat's skills and which of their files reached the model", () => {
  const skills = [{ id: "fog-notes-v1", hash: "f".repeat(64) }];
  const view = (task: Parameters<typeof TaskSkills>[0]["task"]) => renderToStaticMarkup(createElement(TaskSkills, { task }));
  expect(view({})).toBe("");
  expect(view({ skills })).toContain("+fog-notes-v1");
  expect(view({ skills })).not.toContain("reads not reported");
  expect(view({ skills, attempts: 1 })).toContain("reads not reported");
  expect(view({ skills, attempts: 1, skillReads: [] })).toContain("not read");
  const read = view({ skills, attempts: 2, skillReads: [
    { marker: "fog-notes-v1/SKILL.md", request: 1, at: "2026-12-22T10:00:00Z", attempt: 1 },
    { marker: "fog-notes-v1/references/02-aim.md", request: 4, at: "2026-12-22T10:01:00Z", attempt: 1 },
    { marker: "fog-notes-v1/references/05-fog.md", request: 2, at: "2026-12-22T11:00:00Z", attempt: 2 }
  ] });
  expect(read).toContain("SKILL.md read · 2 references");
  expect(read).toContain("references/02-aim.md · request 4, attempt 1");
  expect(read).toContain("references/05-fog.md · request 2, attempt 2");
  const refsOnly = view({ skills, skillReads: [{ marker: "fog-notes-v1/references/02-aim.md", request: 3, at: "2026-12-22T10:00:00Z" }] });
  expect(refsOnly).toContain("SKILL.md not read · 1 reference");
});
