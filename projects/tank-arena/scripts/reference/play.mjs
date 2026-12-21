#!/usr/bin/env node
// Plays local matches on the sample maps with the server's own rules and match driver (engine.mjs); see README.md.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import * as arena from "./engine.mjs";

const USAGE = `Usage: node reference/play.mjs --a <file> --b <file> [--maps all|0-9|3,12,20|random:N] [--swap] [--max-ticks N]
       [--think-latency on|off] [--random-seed N] [--name-a NAME] [--name-b NAME] [--replays DIR] [--json]`;

function fail(message) {
  console.error(`${message}\n${USAGE}`);
  process.exit(2);
}

const MAPS = JSON.parse(fs.readFileSync(new URL("./maps.json", import.meta.url), "utf8"));
const tactical = arena.VARIANT === "tactical-fog";

let opt;
try {
  ({ values: opt } = parseArgs({
    options: {
      a: { type: "string" },
      b: { type: "string" },
      "name-a": { type: "string" },
      "name-b": { type: "string" },
      maps: { type: "string", default: "all" },
      swap: { type: "boolean", default: false },
      "max-ticks": { type: "string" },
      "think-latency": { type: "string", default: "on" },
      "random-seed": { type: "string" },
      replays: { type: "string" },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false }
    }
  }));
} catch (err) {
  fail(err.message);
}
if (opt.help) {
  console.log(USAGE);
  process.exit(0);
}
if (!opt.a || !opt.b) fail("Both --a and --b are required.");
if (!["on", "off"].includes(opt["think-latency"])) fail("--think-latency must be on or off.");
const maxTicks = opt["max-ticks"] === undefined ? arena.RULES.maxTicks : Number(opt["max-ticks"]);
if (!Number.isInteger(maxTicks) || maxTicks < 1) fail("--max-ticks must be a positive integer.");
const randomSeed = opt["random-seed"] === undefined ? null : Number(opt["random-seed"]);
if (randomSeed !== null && !(Number.isSafeInteger(randomSeed) && randomSeed >= 0)) fail("--random-seed must be a non-negative integer.");

// 32-bit draws for map picks, Math.random seeds and ping jitter: repeatable under --random-seed, fresh otherwise.
const next = randomSeed === null ? null : arena.createPrng(randomSeed);
const draw = () => (next ? Math.floor(next() * 2 ** 32) : crypto.randomInt(2 ** 32));

function parseMaps(text) {
  if (text === "all") return MAPS.map((_, i) => i);
  const random = /^random:(\d+)$/.exec(text);
  if (random) {
    const n = Number(random[1]);
    if (n < 1 || n > MAPS.length) fail(`--maps random:N takes N from 1 to ${MAPS.length}.`);
    const order = MAPS.map((_, i) => i);
    for (let i = order.length - 1; i > 0; i--) {
      const j = draw() % (i + 1);
      [order[i], order[j]] = [order[j], order[i]];
    }
    return order.slice(0, n);
  }
  const maps = [];
  for (const part of text.split(",")) {
    const m = /^\s*(\d+)\s*(?:-\s*(\d+)\s*)?$/.exec(part);
    const lo = Number(m?.[1]);
    const hi = Number(m?.[2] ?? m?.[1]);
    if (!m || hi < lo || hi >= MAPS.length) fail(`Invalid --maps "${text}": maps.json holds maps 0 to ${MAPS.length - 1}.`);
    for (let i = lo; i <= hi; i++) maps.push(i);
  }
  return maps;
}

const maps = parseMaps(opt.maps);
const latencyOn = opt["think-latency"] === "on";
arena.setThinkingLatency(latencyOn);
const limits = JSON.parse(fs.readFileSync(new URL("./limits.json", import.meta.url), "utf8"));
const unitMs = limits.thinkingUnitMs;

function load(id, file, name) {
  let code;
  try {
    code = fs.readFileSync(file, "utf8");
  } catch (err) {
    fail(`Cannot read ${file}: ${err.message}`);
  }
  return {
    id,
    name: name ?? path.basename(file, path.extname(file)),
    file,
    code,
    codeHash: crypto.createHash("sha256").update(code).digest("hex"),
    gameVariant: arena.VARIANT,
    version: "local",
    model: "local",
    promptVersion: "local"
  };
}

function simulation(map, seated, pingSeed) {
  const rules = { ...arena.RULES, maxTicks };
  return tactical
    ? new arena.TacticalFogSimulation(MAPS[map], arena.createPrng(pingSeed), rules)
    : new arena.TankSimulation(MAPS[map], seated.map((s) => ({ strategyId: s.id, name: s.name })), rules);
}

const sides = { A: load("A", opt.a, opt["name-a"]), B: load("B", opt.b, opt["name-b"]) };
const totals = Object.fromEntries(Object.keys(sides).map((k) => [k, {
  wins: 0, draws: 0, losses: 0, kills: 0, avgTickMsSum: 0, maxTickMs: 0, stalledTicks: 0, faults: 0, disqualified: 0,
  firstFault: null, firstDisqualification: null
}]));
if (opt.replays) fs.mkdirSync(opt.replays, { recursive: true });

const games = [];
for (const map of maps) {
  // As in official games, both seat orders on a map share its random draws.
  const randomSeeds = [draw(), draw()];
  const pingSeed = tactical ? draw() : undefined;
  for (const aSeat of opt.swap ? [0, 1] : [0]) {
    const seated = aSeat === 0 ? [sides.A, sides.B] : [sides.B, sides.A];
    const { replay, durationMs } = arena.runMatch(seated, simulation(map, seated, pingSeed), { randomSeeds });
    const winner = replay.outcome === "win" ? replay.winnerStrategyId : null;
    const game = { map, aSeat, randomSeeds, ...(tactical ? { pingSeed } : {}), winner, ticks: replay.totalTicks, kills: {}, sides: {}, durationMs };
    for (const [key, seat] of [["A", aSeat], ["B", 1 - aSeat]]) {
      const p = replay.participants[seat];
      const t = totals[key];
      game.kills[key] = p.kills;
      game.sides[key] = {
        seat, avgTickMs: p.avgTickMs, maxTickMs: p.maxTickMs, stalledTicks: p.stalledTicks ?? 0,
        faults: p.faults, disqualifiedReason: p.disqualifiedReason ?? null
      };
      if (!winner) t.draws++;
      else if (winner === key) t.wins++;
      else t.losses++;
      t.kills += p.kills;
      t.avgTickMsSum += p.avgTickMs;
      t.maxTickMs = Math.max(t.maxTickMs, p.maxTickMs);
      t.stalledTicks += p.stalledTicks ?? 0;
      t.faults += p.faults;
      // Tape faults name the seat (Classic) or team (Tactical Fog); both equal the seat index here.
      t.firstFault ??= replay.actionTape?.faults.find((f) => (f.seat ?? f.team) === seat)?.reason ?? null;
      if (p.disqualifiedReason) {
        t.disqualified++;
        t.firstDisqualification ??= `map ${map}: ${p.disqualifiedReason}`;
      }
    }
    games.push(game);
    if (opt.replays) {
      const summary = {
        id: `local-map${map}-a${aSeat}`, gameVariant: arena.VARIANT, seed: replay.seed, mode: "1v1", participants: replay.participants,
        winnerStrategyId: replay.winnerStrategyId, winnerName: winner ? sides[winner].name : null,
        outcome: replay.outcome, totalTicks: replay.totalTicks, durationMs
      };
      fs.writeFileSync(path.join(opt.replays, `map-${map}-a${aSeat}.json`), JSON.stringify({ summary, replay }));
    }
    if (!opt.json) {
      const flags = ["A", "B"].flatMap((k) => {
        const s = game.sides[k];
        return [
          s.stalledTicks ? `${k} stalled ${s.stalledTicks}` : "",
          s.faults ? `${k} faults ${s.faults}` : "",
          s.disqualifiedReason ? `${k} disqualified` : ""
        ].filter(Boolean);
      });
      const result = winner ? `${winner} wins` : "draw";
      console.log(`map ${String(map).padStart(2)}  A in seat ${aSeat}  ${result.padEnd(6)}  ${String(game.ticks).padStart(4)} ticks  kills A ${game.kills.A} B ${game.kills.B}${flags.length ? `  (${flags.join(", ")})` : ""}`);
    }
  }
}

const n = games.length;
const summary = Object.fromEntries(Object.entries(totals).map(([key, t]) => [key, {
  wins: t.wins, draws: t.draws, losses: t.losses,
  score: Number(((t.wins + t.draws / 2) / n).toFixed(4)),
  kills: t.kills,
  avgTickMs: Number((t.avgTickMsSum / n).toFixed(3)),
  maxTickMs: t.maxTickMs,
  stalledTicks: t.stalledTicks,
  faults: t.faults,
  disqualified: t.disqualified
}]));

const clock = typeof process.threadCpuUsage === "function" ? "thread-cpu" : "wall-clock";
const caps = arena.threadCpuCaps() ? "thread-cpu" : "wall-clock";
const warnings = [];
for (const key of Object.keys(sides)) {
  const t = totals[key];
  const s = summary[key];
  if (s.maxTickMs > unitMs) {
    warnings.push(latencyOn
      ? `${key}: slowest decision ${s.maxTickMs} ms exceeds the ${unitMs} ms thinking unit; slow decisions stalled the tank for ${s.stalledTicks} tick${s.stalledTicks === 1 ? "" : "s"}.`
      : `${key}: slowest decision ${s.maxTickMs} ms exceeds the ${unitMs} ms thinking unit; official matches would stall the tank (not charged with --think-latency off).`);
  } else if (s.maxTickMs > unitMs / 2) {
    warnings.push(`${key}: slowest decision ${s.maxTickMs} ms is over half the ${unitMs} ms thinking unit; official timing differs, so keep a margin.`);
  }
  if (t.disqualified) warnings.push(`${key}: disqualified in ${t.disqualified} of ${n} games (${t.firstDisqualification}).`);
  if (t.faults > t.disqualified) warnings.push(`${key}: ${t.faults} faults (first: ${t.firstFault}).`);
}
if (clock === "wall-clock") warnings.push("This Node has no process.threadCpuUsage, so decision times are wall-clock; official workers measure thread CPU.");
if (caps === "wall-clock") warnings.push("decisionHardCapMs and initTimeoutMs use the wall clock here, so a busy machine can fault decisions that official Linux workers, which judge them on thread CPU, would not.");
if (process.platform === "win32") {
  warnings.push(`Windows measures thread CPU in steps of about 16 ms, so decision times here are coarse${latencyOn ? " and stalls are noise (use --think-latency off)" : ""}; official matches run on Linux.`);
}

const report = {
  variant: arena.VARIANT,
  thinkLatency: latencyOn ? "on" : "off",
  clock,
  caps,
  cpuScale: arena.getCpuNormalizationScale(),
  thinkingUnitMs: unitMs,
  maxTicks,
  randomSeed,
  maps,
  a: { file: sides.A.file, name: sides.A.name },
  b: { file: sides.B.file, name: sides.B.name },
  games,
  summary,
  warnings
};

if (opt.json) {
  console.log(JSON.stringify(report, null, 2));
} else {
  const pct = (x) => `${(x * 100).toFixed(1)}%`;
  const a = summary.A;
  console.log(`\n${n} games on ${maps.length} sample map${maps.length === 1 ? "" : "s"}, ${arena.VARIANT}, think latency ${report.thinkLatency}, ${clock} x${report.cpuScale}`);
  console.log(`A (${sides.A.name}) vs B (${sides.B.name}): ${a.wins} W  ${a.draws} D  ${a.losses} L  score ${pct(a.score)} (draws count half)  kills ${a.kills}-${summary.B.kills}`);
  for (const key of ["A", "B"]) {
    const s = summary[key];
    console.log(`${key} decisions: avg ${s.avgTickMs} ms  max ${s.maxTickMs} ms (unit ${unitMs} ms)  stalled ticks ${s.stalledTicks}  faults ${s.faults}  disqualified ${s.disqualified}`);
  }
  for (const w of warnings) console.log(`warning: ${w}`);
}
