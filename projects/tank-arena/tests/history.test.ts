import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { ArenaDatabase } from "../src/server/db.js";
import { DEFAULT_PROMPT_VERSION } from "../src/builtins/prompts.js";

it("preserves a custom guide created in the same second as a shipped revision", () => {
  const db = new ArenaDatabase(":memory:");
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date("2026-12-17T15:00:00+08:00"));
    const custom = db.createPrompt({
      title: "Classic Ricochet — Agent Strategy Guide (R1)",
      content: "Operator edits to a guide with the original title.",
      changelog: "Local edits"
    });
    db.seedPrompts();
    expect(db.getActivePrompt().content).toBe(custom.content);
  } finally {
    vi.useRealTimers();
    db.close();
  }
});

it("promotes all four previous built-in guides in public and existing evaluation environments", () => {
  const dir = mkdtempSync(join(tmpdir(), "arena-guides-"));
  const file = join(dir, "arena.db");
  // Public and headless content hashes recorded from the release at 8b56e50.
  const previous = [
    ["classic", "initial", "20261217-150000",
      "0d9a237c9e8113e60424bce61f18834a9adc0bfd6c86423f4a940a41fa6af90a",
      "715cddb81ddae30ee83e9abf2ab400d3c7e770e21674ebb2ab2091d0abe0970f"],
    ["classic", "iterate", "20261216-120000",
      "31a5fb56e0f774f57eff6ffb130d963fd35a1941773de56322d62fd00555bdce",
      "f873e8a6fd0c0b4d39168d5898d906a5300abdcf80593c024e9d12425f4b3075"],
    ["tactical-fog", "initial", "20261217-150001",
      "577471445f4a6ddd9c7938419b39a7ca248b53315b661724666f9c195183b03f",
      "a30796ab02d98c1f430c121ba12c57c106b50fe6a2bcd462604fef338b91582f"],
    ["tactical-fog", "iterate", "20261216-150001",
      "10699fbc11364e879e4b60a0330afe5c9608631236a0f64f411492f47da671f0",
      "db3b026bf82e0e65349cc300db76810192b988f028c59f8025e2abaee8c7659b"]
  ] as const;
  try {
    const initial = new ArenaDatabase(file);
    initial.seedPrompts();
    const env = initial.createEnvironment();
    initial.close();

    const legacy = new DatabaseSync(file);
    const replace = legacy.prepare(`UPDATE prompts SET version = ?, content = 'prior',
      content_hash = CASE WHEN env_id = 'public' THEN ? ELSE ? END WHERE game_variant = ? AND kind = ?`);
    for (const [variant, kind, version, interactive, headless] of previous) {
      replace.run(version, interactive, headless, variant, kind);
    }
    legacy.close();

    const db = new ArenaDatabase(file);
    try {
      for (const envId of ["public", env.id]) {
        db.seedPrompts(envId);
        for (const [variant, kind, version] of previous) {
          expect(db.getActivePrompt(kind, variant, envId).version).not.toBe(version);
          expect(db.getPrompt(version, envId)?.content).toBe("prior");
        }
      }
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true });
  }
});

it("upgrades shipped guides once while preserving historical links and operator choices", async () => {
  const dir = mkdtempSync(join(tmpdir(), "arena-restart-"));
  const file = join(dir, "arena.db");
  try {
    const initial = new ArenaDatabase(file);
    initial.seedPrompts();
    const privateEnv = initial.createEnvironment();
    const rollback = initial.createEnvironment();
    const custom = initial.createPrompt({ envId: privateEnv.id, title: "Custom", content: "Custom", changelog: "Local" });
    initial.close();

    // The previous release wrote the same default ID for interactive and headless copies.
    const legacy = new DatabaseSync(file);
    legacy.prepare("UPDATE prompts SET version = '20261216-101551', content = 'old', content_hash = ? WHERE version = ?")
      .run("02c84e77cdb01705c0edf50c02f3a056cfbd831f12a1a96a76b47a4c18f5e57a", DEFAULT_PROMPT_VERSION);
    // An operator selected the older version before the server upgrade.
    legacy.prepare(`INSERT INTO prompts (env_id,version,game_variant,kind,title,changelog,content,content_hash,is_active,created_at)
      SELECT env_id,'20261217-150000',game_variant,kind,title,changelog,'newer',?,0,created_at
      FROM prompts WHERE env_id = ? AND version = '20261216-101551'`)
      .run("715cddb81ddae30ee83e9abf2ab400d3c7e770e21674ebb2ab2091d0abe0970f", rollback.id);
    legacy.close();

    const db = new ArenaDatabase(file);
    try {
      await db.seedBuiltins();
      expect(db.getActivePrompt().version).toBe(DEFAULT_PROMPT_VERSION);
      expect(db.getPrompt("20261216-101551")?.content).toBe("old");
      expect(db.getActivePrompt("initial", "classic", privateEnv.id).version).toBe(custom.version);
      expect(db.getPrompt(DEFAULT_PROMPT_VERSION, privateEnv.id)?.isActive).toBe(false);
      expect(db.getActivePrompt("initial", "classic", rollback.id).version).toBe("20261216-101551");
      expect(db.getPrompt(DEFAULT_PROMPT_VERSION, rollback.id)?.isActive).toBe(false);
      db.activatePrompt("20261216-101551");
      await db.seedBuiltins();
      expect(db.getActivePrompt().version).toBe("20261216-101551");
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true });
  }
});
