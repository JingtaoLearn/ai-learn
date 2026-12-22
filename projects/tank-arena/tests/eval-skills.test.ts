import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { buildEvalSkills, skillManifest } from "../scripts/eval-skills/build.mjs";
import { ArenaDatabase } from "../src/server/db.js";
import { finalScoringJob } from "../src/server/finalEvaluation.js";
import { createServer } from "../src/server/index.js";
import { evalProvidersReady } from "../src/shared/evaluation.js";
import type { EvalCompetitorSpec, EvalExperimentRecord } from "../src/shared/types.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PLAYBOOK = "tactical-fog-playbook-v1";
const sha256 = (text: string) => crypto.createHash("sha256").update(text).digest("hex");

function tempDir(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A minimal valid skill; `files` overrides or adds files by relative path. */
function writeSkill(src: string, variant: string, id: string, files: Record<string, string> = {}) {
  const dir = path.join(src, variant, id);
  const all = {
    "SKILL.md": `---\nname: ${id}\ndescription: Fixture notes.\n---\n\n# Notes\n\n<!-- ai-sandbox-skill-read: ${id}/SKILL.md -->\n`,
    "references/01-notes.md": `# More\n\n<!-- ai-sandbox-skill-read: ${id}/references/01-notes.md -->\n`,
    ...files
  };
  for (const [rel, content] of Object.entries(all)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  return dir;
}

describe("eval skill build", () => {
  it.each([[PLAYBOOK, 8], ["tactical-fog-playbook-v2", 9]])("builds the published playbook %s into a manifest hashed like the engine reference", (id, references) => {
    const out = tempDir("eval-skills-out-");
    fs.writeFileSync(path.join(out, "removed-skill-v1.json"), "{}");
    const built = buildEvalSkills(path.join(ROOT, "eval-skills"), out);
    expect(built.map(m => m.id)).toContain(id);
    expect(fs.existsSync(path.join(out, "removed-skill-v1.json"))).toBe(false);
    const manifest = JSON.parse(fs.readFileSync(path.join(out, `${id}.json`), "utf8"));
    expect(manifest).toMatchObject({ id, variant: "tactical-fog" });
    expect(manifest.description.length).toBeLessThanOrEqual(1024);
    const paths = manifest.files.map((f: { path: string }) => f.path);
    expect(paths).toEqual([...paths].sort());
    expect(paths).toContain("SKILL.md");
    expect(paths.filter((p: string) => p.startsWith("references/"))).toHaveLength(references);
    expect(manifest.files.every((f: { content: string }) => !f.content.includes("\r"))).toBe(true);
    expect(manifest.hash).toBe(sha256(JSON.stringify(manifest.files)));
  });

  it("hashes a CRLF checkout like an LF one", () => {
    const lf = writeSkill(tempDir("eval-skills-lf-"), "classic", "notes-v1");
    const crlf = writeSkill(tempDir("eval-skills-crlf-"), "classic", "notes-v1");
    for (const rel of ["SKILL.md", "references/01-notes.md"]) {
      const file = path.join(crlf, rel);
      fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/\n/g, "\r\n"));
    }
    expect(skillManifest("classic", crlf).hash).toBe(skillManifest("classic", lf).hash);
  });

  it.each([
    ["a frontmatter name that differs from the folder", { "SKILL.md": "---\nname: other-v1\ndescription: x\n---\n<!-- ai-sandbox-skill-read: notes-v1/SKILL.md -->\n" }, /must equal its folder name/],
    ["no description", { "SKILL.md": "---\nname: notes-v1\n---\n<!-- ai-sandbox-skill-read: notes-v1/SKILL.md -->\n" }, /has no description/],
    ["a description over 1024 characters", { "SKILL.md": `---\nname: notes-v1\ndescription: ${"x".repeat(1025)}\n---\n<!-- ai-sandbox-skill-read: notes-v1/SKILL.md -->\n` }, /1025 characters; the limit is 1024/],
    ["a reference without its marker", { "references/01-notes.md": "# More\n" }, /01-notes\.md needs the read marker/],
    ["a SKILL.md without its marker in the body", { "SKILL.md": "---\nname: notes-v1\ndescription: Notes.\n---\nBody.\n" }, /SKILL\.md needs the read marker/],
    ["another file's marker", { "references/02-copy.md": "<!-- ai-sandbox-skill-read: notes-v1/references/02-copy.md -->\n<!-- ai-sandbox-skill-read: notes-v1/SKILL.md -->\n" }, /carries the marker of notes-v1\/SKILL\.md/],
    ["a hidden term", { "references/01-notes.md": "<!-- ai-sandbox-skill-read: notes-v1/references/01-notes.md -->\nCall generateTacticalArena(seed).\n" }, /would ship generateTacticalArena/],
    ["an unsafe file name", { "references/bad name.md": "<!-- ai-sandbox-skill-read: notes-v1/references/bad name.md -->\n" }, /unsafe path/],
    ["a hidden term in a file path", { "references/maze.txt": "Plain notes.\n" }, /references\/maze\.txt would ship maze/]
  ])("refuses a skill with %s", (_, files, error) => {
    const src = tempDir("eval-skills-bad-");
    writeSkill(src, "classic", "notes-v1", files as Record<string, string>);
    expect(() => buildEvalSkills(src, path.join(src, "out"))).toThrow(error);
  });

  const fm = (lines: string) => ({ "SKILL.md": `---\n${lines}\n---\n<!-- ai-sandbox-skill-read: notes-v1/SKILL.md -->\n` });
  it.each([
    ["another key", "name: notes-v1\ndescription: Notes.\nlicense: MIT", /only one name and one description line/],
    ["a repeated key", "name: notes-v1\ndescription: Notes.\ndescription: More.", /only one name and one description line/],
    ["a continuation line", "name: notes-v1\ndescription: Notes\n  continued.", /only one name and one description line/],
    ["a comment line", "# comment\nname: notes-v1\ndescription: Notes.", /only one name and one description line/],
    ["no space after the colon", "name: notes-v1\ndescription:Notes.", /only one name and one description line/],
    ["a quoted name", "name: \"notes-v1\"\ndescription: Notes.", /the name must start with a letter/],
    ...["[", "{", "*", "&", "!", "%", "@", "|", ">", "'", "\"", "`", "-", "#", "?", ":", " "].map(c =>
      [`a description starting with ${c}`, `name: notes-v1\ndescription: ${c}Notes.`, /the description must start with a letter/] as const),
    ["\": \" inside a value", "name: notes-v1\ndescription: Notes: more.", /the description must not contain ": "/],
    ["a trailing colon", "name: notes-v1\ndescription: Notes:", /end with ":"/],
    ["\" #\" inside a value", "name: notes-v1\ndescription: Notes #1.", /the description must not contain " #"/],
    ["trailing whitespace", "name: notes-v1\ndescription: Notes. ", /must not end with whitespace/],
    ["a tab", "name: notes-v1\ndescription: Notes\tmore.", /control characters/],
    ["a YAML boolean", "name: notes-v1\ndescription: Yes", /YAML boolean or null/],
    ["< or > in the description", "name: notes-v1\ndescription: Use a<b checks.", /must not contain < or >/]
  ])("refuses frontmatter with %s", (_, lines, error) => {
    const src = tempDir("eval-skills-fm-");
    writeSkill(src, "classic", "notes-v1", fm(lines));
    expect(() => buildEvalSkills(src, path.join(src, "out"))).toThrow(error);
  });

  it("accepts colons, hashes and brackets inside plain values, and refuses reserved words in names", () => {
    const description = "Notes for C# - ratio 3:2, item#4 [x] {y} — fine.";
    const ok = writeSkill(tempDir("eval-skills-fm-"), "classic", "notes-v1", fm(`name: notes-v1\ndescription: ${description}`));
    expect(skillManifest("classic", ok).description).toBe(description);
    for (const id of ["claude-notes-v1", "notes-anthropic-v1"]) {
      const dir = writeSkill(tempDir("eval-skills-fm-"), "classic", id);
      expect(() => skillManifest("classic", dir)).toThrow(/must not contain "claude" or "anthropic"/);
    }
  });

  it("builds only published skills whose files still match their locked hash", () => {
    const src = tempDir("eval-skills-lock-");
    const dir = writeSkill(src, "classic", "notes-v1");
    const out = tempDir("eval-skills-lock-out-");
    const { hash } = skillManifest("classic", dir);
    expect(() => buildEvalSkills(src, out))
      .toThrow(`Skill notes-v1 is not published: add "notes-v1": "${hash}" to eval-skills/published.json.`);
    fs.writeFileSync(path.join(src, "published.json"), JSON.stringify({ "notes-v1": hash }));
    expect(buildEvalSkills(src, out).map(m => m.hash)).toEqual([hash]);
    fs.appendFileSync(path.join(dir, "references", "01-notes.md"), "Edited after publishing.\n");
    expect(() => buildEvalSkills(src, out)).toThrow(/Skill notes-v1 changed after publishing .*new skill id/);
  });

  it("refuses invalid ids, unknown games and an id used by two games", () => {
    for (const [variant, id, error] of [["classic", "Notes_v1", /not a valid skill name/], ["chess", "notes-v1", /not a game variant/]]) {
      const src = tempDir("eval-skills-bad-");
      writeSkill(src, variant as string, id as string);
      expect(() => buildEvalSkills(src, path.join(src, "out"))).toThrow(error);
    }
    const src = tempDir("eval-skills-dup-");
    writeSkill(src, "classic", "notes-v1");
    writeSkill(src, "tactical-fog", "notes-v1");
    expect(() => buildEvalSkills(src, path.join(src, "out"))).toThrow(/more than one game/);
  });
});

const consoleToken = "e".repeat(64);
const workerSecret = "skills-test-worker".padEnd(32, "-");
const worker = { authorization: `Bearer ${workerSecret}` };
const localSecret = "skills-test-local".padEnd(32, "-");
const local = { authorization: `Bearer ${localSecret}` };
const portal = `/api/console/${consoleToken}`;

/** A server with the published playbook and a classic fixture skill, and a Cloud Runner that mounts skills for pi. */
async function skillWorld({ online = true } = {}) {
  const src = tempDir("eval-skills-src-");
  fs.cpSync(path.join(ROOT, "eval-skills", "tactical-fog"), path.join(src, "tactical-fog"), { recursive: true });
  const classic = writeSkill(src, "classic", "classic-notes-v1");
  const published = JSON.parse(fs.readFileSync(path.join(ROOT, "eval-skills", "published.json"), "utf8"));
  fs.writeFileSync(path.join(src, "published.json"),
    JSON.stringify({ ...published, "classic-notes-v1": skillManifest("classic", classic).hash }));
  const out = path.join(src, "out");
  buildEvalSkills(src, out);
  const playbook = JSON.parse(fs.readFileSync(path.join(out, `${PLAYBOOK}.json`), "utf8"));
  vi.stubEnv("EVAL_CONSOLE_TOKEN", consoleToken);
  vi.stubEnv("COMPUTE_WORKER_TOKEN", workerSecret);
  vi.stubEnv("EVAL_LOCAL_RUNNER_TOKEN", localSecret);
  vi.stubEnv("EVAL_LOCAL_RUNNER_ID", "desk");
  const arena: FastifyInstance = await createServer(":memory:").finally(() => vi.unstubAllEnvs());
  onTestFinished(() => arena.close());
  vi.stubEnv("EVAL_SKILLS_DIR", out);
  onTestFinished(() => vi.unstubAllEnvs());
  const post = (url: string, payload: object, headers: Record<string, string> = {}) =>
    arena.inject({ method: "POST", url, payload, headers });
  const heartbeat = (skillClis?: unknown) => post("/api/eval/runner/heartbeat", {
    runnerId: "vm", models: ["m-a", "m-b"], clis: ["pi", "codex"],
    modelClis: { "m-a": ["pi", "codex"], "m-b": ["pi", "codex"] }, skillClis, catalogAt: Date.now()
  }, worker);
  const create = (competitors: object[], gameVariant = "tactical-fog", totalRounds = 2, executionTarget = "cloud") =>
    post(`${portal}/experiments`, { gameVariant, totalRounds, competitors, executionTarget });
  if (online) await heartbeat(["pi", "bogus"]);
  return { arena, post, heartbeat, create, playbook };
}

describe("eval skills on the server", () => {
  it("lists metadata without files and serves files to Runner credentials only", async () => {
    const { arena, playbook } = await skillWorld();
    const all = (await arena.inject("/api/eval/skills")).json().skills;
    expect(all.map((s: { id: string }) => s.id)).toEqual(["classic-notes-v1", PLAYBOOK, "tactical-fog-playbook-v2"]);
    const fog = (await arena.inject("/api/eval/skills?variant=tactical-fog")).json().skills;
    expect(fog.map((s: { id: string }) => s.id)).toEqual([PLAYBOOK, "tactical-fog-playbook-v2"]);
    expect(fog[0]).toEqual({ id: PLAYBOOK, variant: "tactical-fog", description: playbook.description, hash: playbook.hash, fileCount: 9 });
    expect((await arena.inject("/api/eval/skills?variant=chess")).statusCode).toBe(404);
    expect((await arena.inject(`/api/eval/runner/skills/${PLAYBOOK}`)).statusCode).toBe(401);
    const served = await arena.inject({ url: `/api/eval/runner/skills/${PLAYBOOK}`, headers: worker });
    expect(served.statusCode).toBe(200);
    expect(served.json()).toEqual(playbook);
    for (const id of ["missing-v1", "..%2Fclassic-notes-v1", "Classic"]) {
      expect((await arena.inject({ url: `/api/eval/runner/skills/${id}`, headers: worker })).statusCode, id).toBe(404);
    }
    expect((await arena.inject(`${portal}/status`)).json().runner.skillClis).toEqual(["pi"]);
  });

  it("refuses unknown, foreign-game, duplicate and unsupported skills and pins valid ones by hash", async () => {
    const { arena, create, heartbeat, playbook } = await skillWorld();
    const pi = (skills?: unknown, model = "m-a") => ({ cli: "pi", model, ...(skills !== undefined && { skills }) });
    for (const [skills, error] of [
      [["missing-v1"], /Unknown tactical-fog eval skill: "missing-v1"/],
      [["classic-notes-v1"], /Unknown tactical-fog eval skill/],
      [[PLAYBOOK, PLAYBOOK], /up to 16 different skill IDs/],
      [Array.from({ length: 17 }, (_, i) => `s-${i}`), /up to 16 different skill IDs/],
      [[1], /up to 16 different skill IDs/],
      [PLAYBOOK, /up to 16 different skill IDs/]
    ] as const) {
      const reply = await create([pi(skills), pi()]);
      expect(reply.statusCode, JSON.stringify(skills)).toBe(400);
      expect(reply.json().error).toMatch(error);
    }
    const codex = await create([{ cli: "codex", model: "m-a", skills: [PLAYBOOK] }, pi()]);
    expect(codex.json().error).toBe("The Cloud Runner cannot mount skills for codex.");

    const reply = await create([pi([PLAYBOOK]), pi(), pi(undefined, "m-b")]);
    expect(reply.statusCode).toBe(201);
    const pin = { id: PLAYBOOK, hash: playbook.hash };
    const exp: EvalExperimentRecord = (await arena.inject(`/api/env/${reply.json().experiment.envId}/eval`)).json().experiment;
    expect(exp.competitors.map(c => c.skills)).toEqual([[pin], undefined, undefined]);
    expect(exp.competitors[0].label).toBe(`pi / m-a +${PLAYBOOK}`);
    for (const round of exp.rounds) expect(round.tasks.map(t => t.skills)).toEqual([[pin], undefined, undefined]);
    expect(exp.rounds.map(r => r.tasks.map(t => t.strategyName))).toEqual([
      ["Pi-MA+Skill-R1", "Pi-MA-R1", "Pi-MB-R1"], ["Pi-MA+Skill-R2", "Pi-MA-R2", "Pi-MB-R2"]
    ]);
    const ready = async () => (await arena.inject(`/api/env/${exp.envId}/eval`)).json().runnerStatus.providersReady;
    expect(await ready()).toBe(true);
    await heartbeat();
    expect(await ready()).toBe(false);
    expect((await create([pi([PLAYBOOK]), pi()])).statusCode).toBe(400);
  });

  it("says the Runner is offline instead of blaming its skill support", async () => {
    const { create } = await skillWorld({ online: false });
    const reply = await create([{ cli: "pi", model: "m-a", skills: [PLAYBOOK] }, { cli: "pi", model: "m-a" }]);
    expect(reply.statusCode).toBe(409);
    expect(reply.json().error).toMatch(/^The Cloud Runner is offline/);
  });

  it("hands skill seats only to a claim that declares skill support for their harness", async () => {
    const { post, create } = await skillWorld();
    const claim = (runnerId: string, skillClis?: unknown) =>
      post("/api/eval/runner/claim", { runnerId, ...(skillClis !== undefined && { skillClis }) }, worker);
    const skilled = (await create([{ cli: "pi", model: "m-a", skills: [PLAYBOOK] }, { cli: "pi", model: "m-a" }], "tactical-fog", 1)).json().experiment;
    const plain = (await create([{ cli: "pi", model: "m-a" }, { cli: "pi", model: "m-b" }], "tactical-fog", 1)).json().experiment;
    // An older Runner sends no capability and still takes experiments without skills.
    expect((await claim("old")).json().experiment.id).toBe(plain.id);
    for (const skillClis of [undefined, [], ["codex"], "pi", [["pi"]]]) {
      expect((await claim("other", skillClis)).json().experiment, JSON.stringify(skillClis)).toBeNull();
    }
    expect((await claim("vm", ["codex", "pi"])).json().experiment).toMatchObject({ id: skilled.id, status: "running" });
  });

  it("hands a Local skill experiment only to a Local claim that declares skill support", async () => {
    const { post, create } = await skillWorld();
    await post("/api/eval/runner/heartbeat", {
      runnerId: "desk", models: ["m-a"], clis: ["pi"], modelClis: { "m-a": ["pi"] }, skillClis: ["pi"], catalogAt: Date.now()
    }, local);
    const created = await create([{ cli: "pi", model: "m-a", skills: [PLAYBOOK] }, { cli: "pi", model: "m-a" }], "tactical-fog", 1, "local");
    expect(created.statusCode).toBe(201);
    const { id } = created.json().experiment;
    const claim = (skillClis?: string[]) => post("/api/eval/runner/claim", { runnerId: "desk", experimentId: id, skillClis }, local);
    expect((await claim()).json().experiment).toBeNull();
    expect((await claim(["codex"])).json().experiment).toBeNull();
    expect((await claim(["pi"])).json().experiment).toMatchObject({ id, status: "running" });
  });

  it("resumes a paused experiment with a skill outage only once the Runner mounts skills again", async () => {
    const { post, create, heartbeat } = await skillWorld();
    const { experiment } = (await create([{ cli: "pi", model: "m-a", skills: [PLAYBOOK] }, { cli: "pi", model: "m-b" }], "tactical-fog", 1)).json();
    const active = (await post("/api/eval/runner/claim", { runnerId: "vm", skillClis: ["pi"] }, worker)).json().experiment;
    const path = `${portal}/env/${experiment.envId}`;
    await post(`${path}/pause`, {});
    const paused = (await post(`/api/eval/runner/${active.id}/state`, {
      experiment: { ...active, status: "paused", unavailableSkills: ["pi"] }
    }, worker)).json().experiment;
    expect(paused).toMatchObject({ status: "paused", unavailableSkills: ["pi"] });
    const resume = () => post(`${path}/resume`, { expectedUpdatedAt: paused.updatedAt });
    await heartbeat();
    expect((await resume()).statusCode).toBe(409);
    await heartbeat(["pi"]);
    expect((await resume()).statusCode).toBe(200);
  });

  it("refuses a Runner state that alters a seat's skills and a seat key on the skill routes", async () => {
    const { arena, post, create, playbook } = await skillWorld();
    const created = await create([{ cli: "pi", model: "m-a", skills: [PLAYBOOK] }, { cli: "pi", model: "m-b" }], "tactical-fog", 1);
    expect(created.statusCode).toBe(201);
    const active: EvalExperimentRecord = (await post("/api/eval/runner/claim", { runnerId: "vm", skillClis: ["pi"] }, worker)).json().experiment;
    expect(active.rounds[0].tasks[0].skills).toEqual([{ id: PLAYBOOK, hash: playbook.hash }]);
    const state = (exp: EvalExperimentRecord) => post(`/api/eval/runner/${active.id}/state`, { experiment: exp }, worker);
    const altered = [
      (e: EvalExperimentRecord) => { e.rounds[0].tasks[0].skills = [{ id: PLAYBOOK, hash: "0".repeat(64) }]; },
      (e: EvalExperimentRecord) => { delete e.rounds[0].tasks[0].skills; },
      (e: EvalExperimentRecord) => { e.rounds[0].tasks[1].skills = [{ id: PLAYBOOK, hash: playbook.hash }]; },
      (e: EvalExperimentRecord) => { delete e.competitors[0].skills; }
    ];
    for (const alter of altered) {
      const exp = structuredClone(active);
      alter(exp);
      expect((await state(exp)).statusCode).toBe(409);
    }
    const reads = structuredClone(active);
    reads.rounds[0].tasks[0].skillReads = [{ marker: `${PLAYBOOK}/SKILL.md`, request: 1, at: reads.updatedAt, attempt: 1 }];
    expect((await state(reads)).statusCode).toBe(200);

    const seat = await post(`/api/eval/runner/${active.id}/seats`, {
      runnerId: "vm", claimGeneration: active.claimGeneration, round: 1, competitorKey: active.competitors[0].key, attempt: 1
    }, worker);
    expect(seat.statusCode).toBe(200);
    const key = { authorization: `Bearer ${seat.json().key}` };
    expect((await arena.inject({ url: `/api/env/${active.envId}/games/tactical-fog/spec`, headers: key })).statusCode).toBe(200);
    for (const url of [`/api/eval/runner/skills/${PLAYBOOK}`, "/api/eval/skills", "/api/eval/skills?variant=tactical-fog"]) {
      const reply = await arena.inject({ url, headers: key });
      expect(reply.statusCode, url).toBe(403);
      expect(reply.body).not.toContain(playbook.hash);
    }
  });
});

describe("skill arms in names and scores", () => {
  const pin = { id: PLAYBOOK, hash: "f".repeat(64) };

  it("keeps names without skills unchanged and trims the model tag, never +Skill or the round, from a long skill name", () => {
    const db = new ArenaDatabase(":memory:");
    onTestFinished(() => db.close());
    const long = "gemini-4-neon-preview-extended-context";
    const competitors: EvalCompetitorSpec[] = [
      { key: "a", cli: "antigravity", model: long, reasoningEffort: "xhigh", skills: [pin] },
      { key: "b", cli: "antigravity", model: long, reasoningEffort: "medium", skills: [pin] },
      { key: "c", cli: "antigravity", model: long, reasoningEffort: "xhigh" },
      { key: "d", cli: "pi", model: "gpt-6.3-astra" },
      { key: "e", cli: "antigravity", model: long, reasoningEffort: "xhigh", skills: [pin] }
    ];
    const exp = db.createEvalExperiment({
      name: "Skill names", gameVariant: "tactical-fog", totalRounds: 10, feedbackGamesPerStrategy: 10,
      finalGamesPerStrategy: 10, finalSeedsPerPair: 2, swapSeats: true, concurrency: 1, sandboxCpus: 1,
      sandboxMemoryGb: 3, timeoutSec: 0, maxTotalCostUsd: 5, competitors
    });
    const names = exp.rounds.map(r => r.tasks.map(t => t.strategyName));
    expect(names.flat().every(n => n.length <= 48)).toBe(true);
    expect(new Set(names.flat().map(n => n.toLowerCase())).size).toBe(50);
    expect(names[0]).toEqual([
      "Antigravity-Gemini4NeonPreviewExt+Skill-xhigh-R1", "Antigravity-Gemini4NeonPreviewEx+Skill-medium-R1",
      "Antigravity-Gemini4NeonPreviewExte-R1", "Pi-Gpt6.3Astra-R1", "Antigravity-Gemini4NeonPreviewE+Skill-xhigh-2-R1"
    ]);
    expect(names[9]).toEqual([
      "Antigravity-Gemini4NeonPreviewEx+Skill-xhigh-R10", "Antigravity-Gemini4NeonPreviewE+Skill-medium-R10",
      "Antigravity-Gemini4NeonPreviewExte-R10", "Pi-Gpt6.3Astra-R10", "Antigravity-Gemini4NeonPreview+Skill-xhigh-2-R10"
    ]);
  });

  it("counts the skills in the CLI factor of the final evaluation", () => {
    const db = new ArenaDatabase(":memory:");
    onTestFinished(() => db.close());
    const exp = db.createEvalExperiment({
      name: "Skill arms", gameVariant: "tactical-fog", totalRounds: 1, feedbackGamesPerStrategy: 10,
      finalGamesPerStrategy: 10, finalSeedsPerPair: 2, swapSeats: true, concurrency: 1, sandboxCpus: 1,
      sandboxMemoryGb: 3, timeoutSec: 0, maxTotalCostUsd: 5,
      competitors: [
        { key: "skilled", cli: "pi", model: "m", skills: [pin] },
        { key: "plain", cli: "pi", model: "m" }
      ]
    });
    const strategyIds = exp.rounds[0].tasks.map(task => (task.strategyId = `${task.competitorKey}-1`));
    exp.finalEvaluation = {
      status: "completed", trigger: "auto", tournamentId: "tour-final", strategyIds,
      startedAt: exp.createdAt, finishedAt: exp.updatedAt, errorMessage: null
    };
    expect(finalScoringJob(db, exp, ":memory:").entrants.map(e => [e.cli, e.harness])).toEqual([
      [`pi +${PLAYBOOK}`, `pi +${PLAYBOOK} / m @ high`], ["pi", "pi / m @ high"]
    ]);
  });

  it("needs a Runner that mounts skills for each skill seat's harness", () => {
    const runner = { models: ["m"], clis: ["pi", "codex"], modelClis: { m: ["pi", "codex"] as ("pi" | "codex")[] }, skillClis: ["pi"] as "pi"[] };
    const seat = (cli: "pi" | "codex", skills?: typeof pin[]) => ({ key: cli, cli, model: "m", skills });
    expect(evalProvidersReady([seat("pi", [pin]), seat("codex")], runner)).toBe(true);
    expect(evalProvidersReady([seat("codex", [pin])], runner)).toBe(false);
    expect(evalProvidersReady([seat("pi", [pin])], { ...runner, skillClis: undefined })).toBe(false);
  });
});
