import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, onTestFinished } from "vitest";
import { ArenaDatabase } from "../src/server/db.js";
import { finalScoringJob } from "../src/server/finalEvaluation.js";
import { scoreFinalEvaluation } from "../src/server/scoring.js";
import type { EvalCompetitorSpec } from "../src/shared/types";
import { EvalFinalSection } from "../web/src/components/FinalEvaluation";

function scoredComparison() {
  const db = new ArenaDatabase(":memory:");
  onTestFinished(() => db.close());
  const model = "gpt-6.3-astra";
  const competitors: EvalCompetitorSpec[] = [
    { key: "old1", cli: "pi", model },
    { key: "old2", cli: "pi", model },
    { key: "b1", cli: "pi", model, harnessProfile: "bare-v1" },
    { key: "b2", cli: "pi", model, harnessProfile: "bare-v1" },
    { key: "a", cli: "pi", model, harnessProfile: "magic-astra-v1" },
    { key: "m1", cli: "pi", model, harnessProfile: "magic-memory-v1" },
    { key: "m2", cli: "pi", model: "gemini-4-neon", harnessProfile: "magic-memory-v1" }
  ];
  const exp = db.createEvalExperiment({
    name: "Profile comparison", gameVariant: "classic", totalRounds: 2, feedbackGamesPerStrategy: 10,
    finalGamesPerStrategy: 10, finalSeedsPerPair: 2, swapSeats: true, concurrency: 1, sandboxCpus: 1,
    sandboxMemoryGb: 3, timeoutSec: 0, maxTotalCostUsd: 5, competitors,
    piCatalog: {
      imageId: "fixture-image", piVersion: "0.52.1", magicVersion: "2.1.4",
      profiles: ["bare-v1", "magic-memory-v1", "magic-astra-v1"]
    }
  });
  const strategyIds = exp.rounds.flatMap(({ round, tasks }) => tasks.map(task => {
    task.status = "submitted";
    task.strategyId = `${task.competitorKey}-${round}`;
    task.parentStrategyId = round === 1 ? null : `${task.competitorKey}-1`;
    return task.strategyId;
  }));
  exp.finalEvaluation = {
    status: "completed", trigger: "auto", tournamentId: "tour-final-profiles", strategyIds,
    startedAt: exp.createdAt, finishedAt: exp.updatedAt, errorMessage: null
  };
  const job = finalScoringJob(db, exp, ":memory:");
  const games = strategyIds.flatMap((a, i) => strategyIds.slice(i + 1).flatMap((b, j) => {
    const seed = i * strategyIds.length + j;
    return [{ a, b, seed, scoreA: 1 }, { a: b, b: a, seed, scoreA: 0 }];
  }));
  return { exp, results: { ...scoreFinalEvaluation({ ...job, games, replicates: 20 }), computedAt: exp.updatedAt } };
}

it("keeps Pi seats distinct and separates profiles in harness and crossed CLI means, not model means", () => {
  const { results } = scoredComparison();
  expect(results.harnesses.map(h => [h.harness, h.mean.n])).toEqual([
    ["pi / gpt-6.3-astra @ high", 2], ["pi [bare-v1] / gpt-6.3-astra @ high", 2]
  ]);
  expect(results.clis?.map(g => [g.label, g.mean.n])).toEqual([
    ["pi", 2], ["pi [bare-v1]", 2], ["pi [magic-astra-v1]", 1], ["pi [magic-memory-v1]", 2]
  ]);
  expect(results.models?.map(g => [g.label, g.mean.n])).toEqual([
    ["gpt-6.3-astra @ high", 6], ["gemini-4-neon @ high", 1]
  ]);
  expect(results.lineages.map(l => l.lineage)).toEqual(["old1", "old2", "b1", "b2", "a", "m1", "m2"]);
  expect(results.strategies.find(s => s.strategyId === "a-2")).toMatchObject({
    lineage: "a", harness: "pi [magic-astra-v1] / gpt-6.3-astra @ high"
  });
});

it("shows the pinned Pi and Magic versions alongside the profile-specific official scores", () => {
  const { exp, results } = scoredComparison();
  exp.status = "completed";
  exp.finalEvaluation!.results = results;
  const html = renderToStaticMarkup(createElement(EvalFinalSection, { experiment: exp }));
  const table = (name: string) => [...html.matchAll(/<table\b([^>]*)>(.*?)<\/table>/gs)]
    .find(([, attributes]) => attributes.includes(`aria-label="${name}"`))?.[2];
  expect(table("Competitors")).toContain("pi [magic-astra-v1]");
  expect(table("By CLI")).toContain("pi [magic-memory-v1]");
  expect(table("By harness")).toContain("pi [bare-v1]");
  expect(html).toContain(`Pi ${exp.piCatalog!.piVersion}`);
  expect(html).toContain(`Magic ${exp.piCatalog!.magicVersion}`);
});
