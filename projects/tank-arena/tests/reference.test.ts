import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { hiddenTermIn, SAMPLE_MAPS, sampleSeed } from "../scripts/reference/build.mjs";
import { buildDefaultPromptContent, strategyLimits } from "../src/builtins/prompts.js";
import { BUILTIN_STRATEGIES } from "../src/builtins/strategies.js";
import { BUILTIN_TACTICAL_STRATEGIES } from "../src/builtins/tacticalStrategies.js";
import { generateArena, getSpawnPoints } from "../src/engine/maze.js";
import { DEFAULT_RULES, TankSimulation, type ClassicLayout } from "../src/engine/physics.js";
import { createPrng } from "../src/engine/prng.js";
import { generateTacticalArena } from "../src/engine/tacticalArena.js";
import { TacticalFogSimulation } from "../src/engine/tacticalFog.js";
import { runClassicMatch } from "../src/sandbox/classicMatch.js";
import { setCpuNormalizationScaleForTest } from "../src/sandbox/cpuCalibration.js";
import { runTacticalMatch } from "../src/sandbox/tacticalMatch.js";
import { createServer } from "../src/server/index.js";
import type { GameVariant, StrategyRecord, TacticalArenaLayout } from "../src/shared/types.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const VARIANTS: GameVariant[] = ["classic", "tactical-fog"];
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");
const sha256 = (text: string) => crypto.createHash("sha256").update(text).digest("hex");

// The files the agent guides cite, with the symbols they name in each.
const CITED: Record<GameVariant, Record<string, string[]>> = {
  classic: {
    "src/shared/types.ts": ["StrategyState", "StrategyAction", "MatchReplay"],
    "src/engine/physics.ts": ["TankSimulation", "staticState", "dynamicState"],
    "src/sandbox/classicMatch.ts": [],
    "src/sandbox/genericDriver.ts": ["runGenericMatch", "ActorTickTelemetry"],
    "src/server/rating.ts": [],
    "src/server/scoring.ts": ["scoreFinalEvaluation"]
  },
  "tactical-fog": {
    "src/shared/types.ts": ["TacticalStrategyState", "TacticalSquadAction", "MatchReplay"],
    "src/engine/tacticalFog.ts": ["TacticalFogSimulation", "buildStateForTeam"],
    "src/sandbox/tacticalMatch.ts": ["parseSquadAction"],
    "src/sandbox/genericDriver.ts": ["runGenericMatch", "ActorTickTelemetry"],
    "src/server/rating.ts": [],
    "src/server/scoring.ts": ["scoreFinalEvaluation"]
  }
};

interface Manifest {
  variant: GameVariant;
  hash: string;
  files: Array<{ path: string; content: string }>;
}

let out = "";
const manifest = (variant: GameVariant): Manifest =>
  JSON.parse(fs.readFileSync(path.join(out, `${variant}.json`), "utf8"));
const sampleMaps = (variant: GameVariant): unknown[] =>
  JSON.parse(manifest(variant).files.find((f) => f.path === "maps.json")!.content);

/** A match of the server's own driver on sample map `map`, seeded as play.mjs reports. */
function officialGame(variant: GameVariant, seated: StrategyRecord[], map: number, game: { randomSeeds: number[]; pingSeed?: number }) {
  const layout = sampleMaps(variant)[map];
  if (variant === "tactical-fog") {
    const sim = new TacticalFogSimulation(layout as TacticalArenaLayout, createPrng(game.pingSeed!));
    return runTacticalMatch(seated, sim, { randomSeeds: game.randomSeeds }).replay;
  }
  const entries = seated.map((s) => ({ strategyId: s.id, name: s.name }));
  return runClassicMatch(seated, new TankSimulation(layout as ClassicLayout, entries), { randomSeeds: game.randomSeeds }).replay;
}

beforeAll(() => {
  out = fs.mkdtempSync(path.join(os.tmpdir(), "tank-reference-"));
  execFileSync(process.execPath, [path.join(ROOT, "scripts/reference/build.mjs"), out], { cwd: ROOT });
}, 120_000);

afterAll(() => {
  fs.rmSync(out, { recursive: true, force: true });
});

describe("engine reference bundle", () => {
  it.each(VARIANTS)("%s ships the server's rule and ranking sources verbatim, its limits and nothing from validation, the pool or built-ins", (variant) => {
    const { hash, files } = manifest(variant);
    expect(sha256(JSON.stringify(files))).toBe(hash);
    const byPath = new Map(files.map((f) => [f.path, f.content]));
    const tactical = variant === "tactical-fog";
    const verbatim = [
      "src/engine/geometry.ts", "src/engine/prng.ts", "src/sandbox/cpuCalibration.ts", "src/sandbox/genericDriver.ts",
      "src/sandbox/seatRuntime.ts",
      "src/server/rating.ts", "src/server/scoring.ts",
      ...(tactical ? ["src/engine/tacticalFog.ts", "src/sandbox/tacticalMatch.ts"] : ["src/engine/physics.ts", "src/sandbox/classicMatch.ts"])
    ];
    const generated = [
      "README.md", "engine.mjs", "limits.json", "maps.json", "play.mjs", "src/index.ts", "src/server/tournamentPlan.ts", "src/shared/types.ts"
    ];
    expect([...byPath.keys()]).toEqual([...verbatim, ...generated].sort());
    for (const rel of verbatim) expect(byPath.get(rel), rel).toBe(read(rel));
    expect(byPath.get("play.mjs")).toBe(read("scripts/reference/play.mjs"));
    expect(JSON.parse(byPath.get("limits.json")!)).toEqual(strategyLimits(variant));

    // Every shipped declaration is the server's own text; only what the shipped code uses is included.
    const types = ts.createSourceFile("types.ts", byPath.get("src/shared/types.ts")!, ts.ScriptTarget.Latest, true);
    const names = types.statements.map((st) => (st as ts.InterfaceDeclaration).name.text);
    for (const st of types.statements) expect(read("src/shared/types.ts")).toContain(st.getText(types));
    expect(names).toContain(tactical ? "TacticalStrategyState" : "StrategyState");
    expect(names).toContain("TournamentPlanItem");
    expect(names).toContain("EvalFinalResults");
    expect(names).not.toContain("EvalExperimentRecord");
    const plan = byPath.get("src/server/tournamentPlan.ts")!;
    expect(read("src/server/compute.ts")).toContain(plan.slice(plan.indexOf("/**")));

    const engine = byPath.get("engine.mjs")!;
    const imports = [...engine.matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]);
    expect(imports.length).toBeGreaterThan(0);
    expect(imports.every((spec) => spec.startsWith("node:"))).toBe(true);
    const all = files.map((f) => f.content).join("\n");
    for (const internal of ["FORBIDDEN_RULES", "STRATEGY_WORKER_SOURCE", "resourceLimits", "BUILTIN_STRATEGIES", "BUILTIN_TACTICAL"]) {
      expect(all).not.toContain(internal);
    }
    for (const bot of [...BUILTIN_STRATEGIES, ...BUILTIN_TACTICAL_STRATEGIES]) expect(all).not.toContain(bot.code);

    // The README points agents at the official score and keeps Bradley-Terry as a companion.
    expect(byPath.get("README.md")).toMatch(/Official score: the final evaluation's mean score[^|]*\| `src\/server\/scoring\.ts` \(`scoreFinalEvaluation`\)/);
    expect(byPath.get("README.md")).toMatch(/Bradley-Terry ratings: a companion scale/);

    // 32 sample maps are 37 KiB of Classic's 233 KiB and 105 KiB of Tactical Fog's 344 KiB.
    const kib = files.reduce((sum, f) => sum + Buffer.byteLength(f.content), 0) / 1024;
    expect(kib).toBeLessThan(tactical ? 348 : 235);
  });

  it.each(VARIANTS)("%s ships nothing on the build's hidden list", (variant) => {
    for (const { path: rel, content } of manifest(variant).files) expect(hiddenTermIn(content), `${variant}/${rel}`).toBeUndefined();
  });

  it("hides map generation and its modules, the seeded entry points, the realm-seed derivation, RNG constants and sample seeds", () => {
    const shown = [
      "generateTacticalArena", "generateArena", "getSpawnPoints", "createTacticalSimulation", "createClassicSimulation",
      "drawArenaWalls", "drawTacticalLayout", "MAP_REVISION",
      "src/engine/maze.ts", "the maze", "./engine/tacticalArena.js", "src/engine/tacticalArena.ts", "inProcessRunner",
      "realmRandomSeed", "`realm:${seed}:${seat}`",
      // esbuild prints the RNG constants in decimal.
      "0x51a7c311", String(0x51a7c311), "0x2f6e2b1", String(0x2f6e2b1), "0x9e3779b9", String(0x9e3779b9),
      ...Array.from({ length: SAMPLE_MAPS }, (_, i) => `{"seed":${sampleSeed(i)}}`)
    ];
    for (const text of shown) {
      expect(hiddenTermIn(text), text).toBeDefined();
      expect(hiddenTermIn(text.toUpperCase()), text).toBeDefined();
    }
    // The replay fields, the layout type and the realm source keep their names.
    expect(hiddenTermIn("tacticalArena?: TacticalArenaLayout; mapRevision?: number; a realm, REALM_RANDOM_SOURCE")).toBeUndefined();
  });

  it.each(VARIANTS)("%s samples deterministic revision 2 maps from seeds no real game uses, without the seeds", (variant) => {
    const maps = sampleMaps(variant);
    expect(maps).toHaveLength(SAMPLE_MAPS);
    const unseeded = <T extends { seed?: number }>({ seed: _seed, ...layout }: T) => layout;
    maps.forEach((map, i) => {
      const seed = sampleSeed(i);
      expect(seed).toBeGreaterThanOrEqual(2 ** 31);
      expect(map).toEqual(variant === "tactical-fog"
        ? unseeded(generateTacticalArena(seed, 2))
        : { arena: unseeded(generateArena(seed, 2)), spawns: getSpawnPoints(4, seed) });
    });
    const text = manifest(variant).files.find((f) => f.path === "maps.json")!.content;
    expect(text).not.toContain('"seed"');
    // One compact layout per line.
    expect(text.split("\n")).toHaveLength(SAMPLE_MAPS + 3);
    expect(text).not.toMatch(/": /);
  });

  it("type-checks the shipped sources on their own", () => {
    for (const variant of VARIANTS) {
      const src = path.join(out, variant, "src");
      const program = ts.createProgram(ts.sys.readDirectory(src, [".ts"]), {
        target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext,
        strict: true, noEmit: true, skipLibCheck: true, types: ["node"], typeRoots: [path.join(ROOT, "node_modules/@types")]
      });
      const errors = ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
      expect(errors, variant).toEqual([]);
    }
  }, 60_000);

  it.each(VARIANTS)("%s guides cite only files and symbols the bundle ships", (variant) => {
    const byPath = new Map(manifest(variant).files.map((f) => [f.path, f.content]));
    const guides = (["initial", "iterate"] as const).flatMap((kind) => [false, true].map((headless) => buildDefaultPromptContent(variant, kind, headless)));
    for (const rel of ["README.md", "limits.json", "maps.json", "engine.mjs", "play.mjs"]) expect(byPath.has(rel), rel).toBe(true);
    for (const text of guides) {
      for (const [, rel] of text.matchAll(/`(?:\.\/reference\/)?(src\/[\w/]+\.ts)`/g)) expect(Object.keys(CITED[variant])).toContain(rel);
    }
    for (const [rel, symbols] of Object.entries(CITED[variant])) {
      expect(byPath.has(rel), rel).toBe(true);
      for (const symbol of symbols) {
        expect(guides.some((text) => text.includes(symbol)), symbol).toBe(true);
        expect(byPath.get(rel), `${rel}: ${symbol}`).toMatch(new RegExp(`\\b${symbol}\\b`));
      }
    }
  });
});

describe("engine reference route", () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    process.env.REFERENCE_DIR = out;
    app = await createServer(":memory:");
  });

  afterAll(async () => {
    await app.close();
    delete process.env.REFERENCE_DIR;
  });

  it("serves each game's manifest in blind and public environments", async () => {
    const env = (await app.inject({ method: "POST", url: "/api/env", payload: {} })).json().environment;
    expect(env.blindMode).toBe(true);
    for (const variant of VARIANTS) {
      const res = await app.inject(`/api/env/${env.id}/games/${variant}/reference`);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual(manifest(variant));
    }
    const gzipped = await app.inject({ url: "/api/games/classic/reference", headers: { "accept-encoding": "gzip" } });
    expect(gzipped.headers["content-encoding"]).toBe("gzip");
    expect((await app.inject(`/api/env/${env.id}/games/chess/reference`)).statusCode).toBe(404);
    expect((await app.inject(`/api/env/${"0".repeat(64)}/games/classic/reference`)).statusCode).toBe(404);
  });

  it("reports a missing build instead of serving stale content", async () => {
    process.env.REFERENCE_DIR = path.join(out, "missing");
    try {
      const res = await app.inject("/api/games/tactical-fog/reference");
      expect(res.statusCode).toBe(404);
      expect(res.json().error).toMatch(/build:reference/);
    } finally {
      process.env.REFERENCE_DIR = out;
    }
  });
});

describe("play.mjs fidelity", () => {
  const PAIRS: Record<GameVariant, Array<[string, string]>> = {
    classic: [["builtin-chaser-bot", "builtin-ricochet-sniper"], ["builtin-target-dummy", "builtin-phantom-dodger"]],
    "tactical-fog": [["builtin-tac-iron-vanguard", "builtin-tac-shadow-pincer"], ["builtin-tac-frontier-recruits", "builtin-tac-iron-vanguard"]]
  };
  const MAPS = [0, 13, 31];

  function builtin(id: string, variant: GameVariant): StrategyRecord {
    const spec = [...BUILTIN_STRATEGIES, ...BUILTIN_TACTICAL_STRATEGIES].find((s) => s.id === id)!;
    return {
      id, name: spec.name, code: spec.code, codeHash: sha256(spec.code), gameVariant: variant,
      version: "builtin", model: "builtin", promptVersion: "builtin"
    } as StrategyRecord;
  }

  // Timing-free on both sides: a fixed CPU clock in the official driver, --think-latency off locally.
  it.each(VARIANTS)("%s: local games equal the official driver's on the same map and draws, seat by seat and tick by tick", (variant) => {
    const clock = vi.spyOn(process, "threadCpuUsage").mockReturnValue({ user: 0, system: 0 });
    setCpuNormalizationScaleForTest(1);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tank-fidelity-"));
    try {
      for (const pair of PAIRS[variant]) {
        const [a, b] = pair.map((id) => builtin(id, variant));
        const files = [a, b].map((s) => path.join(dir, `${s.id}.js`));
        files.forEach((file, i) => fs.writeFileSync(file, [a, b][i].code));
        const replays = path.join(dir, `replays-${a.id}`);
        const report = JSON.parse(execFileSync(process.execPath, [
          path.join(out, variant, "play.mjs"), "--a", files[0], "--b", files[1], "--name-a", a.name, "--name-b", b.name,
          "--maps", MAPS.join(","), "--swap", "--think-latency", "off", "--json", "--replays", replays
        ], { encoding: "utf8" }));
        expect(report.games).toHaveLength(MAPS.length * 2);
        for (const game of report.games) {
          const seated = game.aSeat === 0 ? [a, b] : [b, a];
          const replay = officialGame(variant, seated, game.map, game);
          const official = {
            winner: replay.outcome === "win" ? (replay.winnerStrategyId === a.id ? "A" : "B") : null,
            ticks: replay.totalTicks,
            kills: { A: replay.participants[game.aSeat].kills, B: replay.participants[1 - game.aSeat].kills }
          };
          const where = `${a.id} vs ${b.id}, map ${game.map}, A in seat ${game.aSeat}`;
          expect({ winner: game.winner, ticks: game.ticks, kills: game.kills }, where).toEqual(official);
          // Through JSON as served replays are, so an in-memory -0 reads as 0 on both sides.
          const local = JSON.parse(fs.readFileSync(path.join(replays, `map-${game.map}-a${game.aSeat}.json`), "utf8"));
          expect(local.replay.actionTape, where).toEqual(JSON.parse(JSON.stringify(replay.actionTape)));
          expect(local.replay, where).not.toHaveProperty("seed");
          expect(local.summary, where).not.toHaveProperty("seed");
        }
      }
    } finally {
      clock.mockRestore();
      setCpuNormalizationScaleForTest(null);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 300_000);

  it("draws each map's Math.random seeds at random, repeats them under --random-seed, and the official driver draws the same with them", () => {
    const code = "function decide() { return { drive: Math.random() * 2 - 1, turn: Math.random() * 2 - 1, fire: Math.random() < 0.1 }; }";
    const clock = vi.spyOn(process, "threadCpuUsage").mockReturnValue({ user: 0, system: 0 });
    setCpuNormalizationScaleForTest(1);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tank-random-"));
    try {
      const file = path.join(dir, "random.js");
      fs.writeFileSync(file, code);
      const play = (run: string, ...extra: string[]) => {
        const replays = path.join(dir, `replays-${run}`);
        const report = JSON.parse(execFileSync(process.execPath, [
          path.join(out, "classic", "play.mjs"), "--a", file, "--b", file, "--maps", "random:2", "--max-ticks", "120",
          "--think-latency", "off", "--json", "--replays", replays, ...extra
        ], { encoding: "utf8" }));
        const { map, randomSeeds } = report.games[0];
        return { map, randomSeeds, tape: JSON.parse(fs.readFileSync(path.join(replays, `map-${map}-a0.json`), "utf8")).replay.actionTape };
      };
      const [first, again, other] = [play("1", "--random-seed", "7"), play("2", "--random-seed", "7"), play("3")];
      expect(again).toEqual(first);
      expect(other.randomSeeds).not.toEqual(first.randomSeeds);
      expect(first.randomSeeds[0]).not.toBe(first.randomSeeds[1]);
      const seat = (id: string) => ({ id, name: id, code, codeHash: sha256(code), gameVariant: "classic" } as StrategyRecord);
      const sim = new TankSimulation(sampleMaps("classic")[first.map] as ClassicLayout, [{ strategyId: "A", name: "A" }, { strategyId: "B", name: "B" }], {
        ...DEFAULT_RULES, maxTicks: 120
      });
      const official = runClassicMatch([seat("A"), seat("B")], sim, { randomSeeds: first.randomSeeds }).replay;
      expect(first.tape).toEqual(JSON.parse(JSON.stringify(official.actionTape)));
    } finally {
      clock.mockRestore();
      setCpuNormalizationScaleForTest(null);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
