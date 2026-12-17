import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { ArenaDatabase } from "../src/server/db.js";
import { DEFAULT_PROMPT_VERSION } from "../src/builtins/prompts.js";

it("upgrades shipped guides once while preserving historical links and operator choices", async () => {
  const dir = mkdtempSync(join(tmpdir(), "arena-restart-"));
  const file = join(dir, "arena.db");
  try {
    const initial = new ArenaDatabase(file);
    initial.seedPrompts();
    const privateEnv = initial.createEnvironment();
    const custom = initial.createPrompt({ envId: privateEnv.id, title: "Custom", content: "Custom", changelog: "Local" });
    initial.close();

    // The previous release wrote the same default ID for interactive and headless copies.
    const legacy = new DatabaseSync(file);
    legacy.prepare("UPDATE prompts SET version = '20261216-101551', content = 'old', content_hash = 'old' WHERE version = ?")
      .run(DEFAULT_PROMPT_VERSION);
    legacy.close();

    const db = new ArenaDatabase(file);
    try {
      await db.seedBuiltins();
      expect(db.getActivePrompt().version).toBe(DEFAULT_PROMPT_VERSION);
      expect(db.getPrompt("20261216-101551")?.content).toBe("old");
      expect(db.getActivePrompt("initial", "classic", privateEnv.id).version).toBe(custom.version);
      expect(db.getPrompt(DEFAULT_PROMPT_VERSION, privateEnv.id)?.content).toContain("Headless");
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
