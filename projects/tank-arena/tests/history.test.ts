import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { ArenaDatabase } from "../src/server/db.js";
import {
  DEFAULT_ITERATE_PROMPT_VERSION,
  DEFAULT_PROMPT_VERSION,
  DEFAULT_TACTICAL_ITERATE_PROMPT_VERSION,
  DEFAULT_TACTICAL_PROMPT_VERSION
} from "../src/builtins/prompts.js";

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

// Public and headless content hashes of the 20261222-00000x guides as production served them, and the versions replacing them.
const SHIPPED_20261222 = [
  ["classic", "initial", "20261222-000000",
    "f46a4592240aa4e360ea9a312a536d782f1d6e7e096065fafbbe7ccb6b88fb8f",
    "560ac9adfef8ddccf8b5a63e5ed4b24a314544c282e11d8c29d7af83f4a8e4f1", DEFAULT_PROMPT_VERSION],
  ["classic", "iterate", "20261222-000001",
    "96d96ab720fd64b384a0af80b1f86aba53b1235bcbb5410bc81896f4520d8be9",
    "01f3e11497f334cddcd4073cb8e285d8a37f52dccfe3d3b76666eba45ae106cb", DEFAULT_ITERATE_PROMPT_VERSION],
  ["tactical-fog", "initial", "20261222-000002",
    "41a73cceab68f229a26617e0bd2569eca233470e9bef830546598f4f9640e5a5",
    "6ae839e8af83e6adf3a9c3b63aef80a32231e31250cd91ffe5c9c61f57f41145", DEFAULT_TACTICAL_PROMPT_VERSION],
  ["tactical-fog", "iterate", "20261222-000003",
    "eb3c54db02c105458bb50acec61c1b0278be3f98ae236f932f8e4aebc714b303",
    "d52f871a4334ce1c0138e53a9ccb76f24297d8ffa007bae001771d931e70b53f", DEFAULT_TACTICAL_ITERATE_PROMPT_VERSION]
] as const;

// Public and headless content hashes of earlier built-in releases; null where the public guide is still current.
const RELEASES = {
  "8b56e50": [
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
  ],
  "20261218-12000x": [
    ["classic", "initial", "20261218-120000",
      "d3ab6692c78dbb989e630c4c37a240fec092a409c9a36370ecd3b3f8cf35fa38",
      "1d9a6d3bc4029fcb6a0ee5e01903a9e8afd46b40164cf100fa927995c0f42e99"],
    ["classic", "iterate", "20261218-120001",
      "8e2548f13917a3dff77f8897cd085be7fe68a66154b566336833ce8d7af8f46e",
      "b64e00f292d51425e06f64bd9ca39e06480b27586533c52b9db24612014ef305"],
    ["tactical-fog", "initial", "20261218-120002",
      "ebe95f6f0502405bf27a6cd5e4f1f92a678de0b97c3caf1fed52a27ce3294ac7",
      "123cb056cb9ae463d4fe1cdcde98b7dd10bf39a78723320ec9afbf566983775c"],
    ["tactical-fog", "iterate", "20261218-120003",
      "003df13cc049da164f3ade2cb6f5a7399b7ae6e374aeae35dd6be1e39180a02d",
      "9dc4379dec364835bd9a6f59c66318123d6407bb2e2d36137e379a5daf25a3cd"]
  ],
  "20261218-23000x": [
    ["classic", "initial", "20261218-230000",
      "4eab33400e936b62e30fb4e99add3e31e42472da2c4a81623568131755950953",
      "080a9d37daf2d8d23f9f6f7d5ee11bc1f88aa9bb266b4d8fde0e3a45928f2ac5"],
    ["classic", "iterate", "20261218-230001",
      "fb788b81478c7c4d26d3a2385acad068d87db3060874d8f70bcddb2f50258e97",
      "7c8c8f08fcddd09b6ccb526c2df3dd8d95f96b6c6b9d6f34475f233a0b6cee55"],
    ["tactical-fog", "initial", "20261218-230002",
      "666da204baa6b02ef42b19fb648bd95f378c4cfa884320143718d9fc2a32935f",
      "bbb629080ad5157c985b1d3f3499ee877ff3b06ae3fe82c98165d738c1fff906"],
    ["tactical-fog", "iterate", "20261218-230003",
      "c6cdbfc439f3b0619912e622253e490cecb7148cfd0e23a6849eb6c9d42beab5",
      "84794050cfd7c2506ab172c17fb2a68233eb463529341c7b747d97bf1c40c555"]
  ],
  // Only the iterate guides changed after this release (the R2+ tournament composition).
  "20261219-22000x": [
    ["classic", "iterate", "20261219-220001",
      "659f0686166a061aba252a397dff224040a7883322c1b01322b344d664b5adac",
      "5d094038450e63eac913539dfe2518e4d9689b9ee8f689ec68a3b4c2e3c6da16"],
    ["tactical-fog", "iterate", "20261219-220003",
      "8793304bb1e1da6107ef083dad47ce01d3c2be6bb860284e15cb5bf204d7e1e1",
      "877d44e40baac3d698406d077f083d1541662accbd44efa63835aa55d0730dca"]
  ],
  // The last guides that restated the rules in prose.
  "20261220-13000x": [
    ["classic", "initial", "20261219-220000",
      "aab7ef0c4b1f621b43a23c2f980cb1b71c9552a3350cc9f8698688de2502a302",
      "c8dfab5fa6b7c95afe940565c152595bab48770ce16bd961deeb037db233cc0e"],
    ["classic", "iterate", "20261220-130001",
      "2fccc5a132bcc3384bd28b95c1ba5430b17a09715be0e1f881607fc9951a9bcc",
      "7d928f71232aa1508761beb1e57783533141ab6c8df91b126b5c7f6cf431831b"],
    ["tactical-fog", "initial", "20261219-220002",
      "a156630cf368279a1148b0416b6aabd5d662609dc4cad05dfa74a7a570191b0d",
      "48b3b6e274bd783e3ade4b057942b579b61a5380dd0ac0fc5347e89e7aa91eca"],
    ["tactical-fog", "iterate", "20261220-130003",
      "870aa2fcd7fa8e33d46fa427717bcd24b45398eeeaa44de1679e6aa9e986a6e6",
      "2076f8edc1d9a3a197b3485c31032a1b97d0b0c873453dab6d9bd8831ed664db"]
  ],
  // The last guides that faulted decisions still running at the cap on the wall clock.
  "20261220-18000x": [
    ["classic", "initial", "20261220-180000",
      "e273bd23995372f7ee1defd28631168ce4a43379e02206e77e573db91924d658",
      "88f7de64fa3b1eff63eda4b12d2fda40ff86640ddb8f77865965493a3454281e"],
    ["classic", "iterate", "20261220-180001",
      "0e7a27396e8d6b0130e28673ebef0035fb6f2433d43c8b1616e43bab0d948511",
      "919abda7d24efc4d5cc1647b3a176aa78e21fa606af0e08f519d766f1a1bc34f"],
    ["tactical-fog", "initial", "20261220-180002",
      "d18406a52fa6146c01f0c313dce5601fca9cb589ee0a4e33bf6757da5ab4036e",
      "7a4ffa860ec59065dd580641762710fc4d854d1218549de2a885182b4423ef0d"],
    ["tactical-fog", "iterate", "20261220-180003",
      "6ce955a5bd5f7aa5d56597e0dbc44db6005c38e4462e6d3f2b79e58c5b4ce200",
      "50be92f722594dbc46a49697bfcdc4749154f2f2fdfe81270e66c12eb76c1d86"]
  ],
  // The last guides that called Math.random unseeded.
  "20261220-23000x": [
    ["classic", "initial", "20261220-230000",
      "2bbc8e5f1ee4a92b8ac60c2623eb2345a97a9ac56383002460201e86d7d63044",
      "ee0eb57e91f57382f5601372a2e880689adae3cd52466f899c7ca2065345b1ea"],
    ["classic", "iterate", "20261220-230001",
      "55b56fe6f6b8d5ca215c4ce59d89691ecf613572b79d77217a4dfdee2216f78a",
      "ac6b713d8c53128f18dd62488f223d178075679e22dca4bf3877a3438e04875e"],
    ["tactical-fog", "initial", "20261220-230002",
      "cb2de12621ff4e5eaf05037fb6e64867e1ee1d88dc93eb8b1b7b5a78dcd46adb",
      "d79d794650a52ef636a60c368ad17e0c716127b3928c55f8a2229758ae41f912"],
    ["tactical-fog", "iterate", "20261220-230003",
      "5d21c207cff8229c3eccc956cdf5448125440878636a8649980277659bb2cac3",
      "4e702660b8a8ea9d2fee51d1baf741f0770b930d0482b4f5ff8552a57a33671c"]
  ],
  // The last guides that promised feedback after the last round.
  "20261220-23300x": [
    ["classic", "initial", "20261220-233000", null,
      "5ce40b682ac3c0a522c161eb1251bcc4c3ca40ba7ebfc6d72a1366be8999b484"],
    ["classic", "iterate", "20261220-233001", null,
      "565c61c09c2e6201944bcfc0d9148274ade2732c3bd4819160b42980f15fd761"],
    ["tactical-fog", "initial", "20261220-233002", null,
      "cfc51dfb292f15d1962a9c1878dbadbfa386aa3f71dc5ee09006d59ad359f950"],
    ["tactical-fog", "iterate", "20261220-233003", null,
      "7991299dc0098f54f4c4d3913a17e6ae15bf7ea64f4323531345781fe0f89f9f"]
  ],
  // The last guides that described point-symmetric maps and default sparring seeds (production, 2026-12-22).
  "20261222-00000x": SHIPPED_20261222.map(([variant, kind, version, publicHash, headlessHash]) =>
    [variant, kind, version, publicHash, headlessHash] as const)
} as const;

it("moves every environment off the shipped 20261222-00000x guides to the current ones, and seeds a fresh one with them", () => {
  const dir = mkdtempSync(join(tmpdir(), "arena-20261222-"));
  const file = join(dir, "arena.db");
  try {
    const initial = new ArenaDatabase(file);
    initial.seedPrompts();
    const env = initial.createEnvironment();
    for (const [variant, kind, , , , current] of SHIPPED_20261222) {
      for (const envId of ["public", env.id]) expect(initial.getActivePrompt(kind, variant, envId).version).toBe(current);
    }
    initial.close();

    // The rows production holds: the shipped versions, active, with their public and headless hashes.
    const legacy = new DatabaseSync(file);
    const replace = legacy.prepare(`UPDATE prompts SET version = ?, content = 'shipped',
      content_hash = CASE WHEN env_id = 'public' THEN ? ELSE ? END WHERE game_variant = ? AND kind = ?`);
    for (const [variant, kind, version, publicHash, headlessHash] of SHIPPED_20261222) {
      replace.run(version, publicHash, headlessHash, variant, kind);
    }
    legacy.close();

    const db = new ArenaDatabase(file);
    try {
      for (const envId of ["public", env.id]) {
        db.seedPrompts(envId);
        for (const [variant, kind, version, , , current] of SHIPPED_20261222) {
          expect(db.getActivePrompt(kind, variant, envId).version).toBe(current);
          expect(db.getPrompt(version, envId)).toMatchObject({ content: "shipped", isActive: false });
        }
      }
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true });
  }
});

it.each(Object.entries(RELEASES))("promotes every %s built-in guide in public and existing evaluation environments", (_, previous) => {
  const dir = mkdtempSync(join(tmpdir(), "arena-guides-"));
  const file = join(dir, "arena.db");
  try {
    const initial = new ArenaDatabase(file);
    initial.seedPrompts();
    const env = initial.createEnvironment();
    initial.close();

    const legacy = new DatabaseSync(file);
    const replace = legacy.prepare(`UPDATE prompts SET version = ?, content = 'prior', content_hash = ?
      WHERE env_id = ? AND game_variant = ? AND kind = ?`);
    for (const [variant, kind, version, interactive, headless] of previous) {
      if (interactive) replace.run(version, interactive, "public", variant, kind);
      replace.run(version, headless, env.id, variant, kind);
    }
    legacy.close();

    const db = new ArenaDatabase(file);
    try {
      for (const envId of ["public", env.id]) {
        db.seedPrompts(envId);
        for (const [variant, kind, version, interactive] of previous) {
          if (envId === "public" && !interactive) continue;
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

it("replaces the approved Public Classic pair and the 20261217-22000x guides, but not other choices", async () => {
  const dir = mkdtempSync(join(tmpdir(), "arena-supersede-"));
  const file = join(dir, "arena.db");
  // Public and headless content hashes of the 20261217-22000x release.
  const shipped = [
    ["classic", "initial", "20261217-220000", DEFAULT_PROMPT_VERSION,
      "913965f93431b253674abee089c51bf7dd1c46c808fa4383f78ad6def67f476e",
      "96843a65fcd044a7dbe5edf3a7836e970fc555ec2c9411a8cb440fecbbc705e9"],
    ["classic", "iterate", "20261217-220001", DEFAULT_ITERATE_PROMPT_VERSION,
      "b41625ff27b9ab51e59c4caedbc14fbaff16946f12afd13f738c7df383933476",
      "736e6fc5baca0345b618dc9afd492b3f51eded410f9e0245a36184df774c3550"],
    ["tactical-fog", "initial", "20261217-220002", DEFAULT_TACTICAL_PROMPT_VERSION,
      "ab793f0638043475ae72194adf14c7042ec3268822c8db5a948c529ed2484a49",
      "f21deca545eecf86326c6e5ad53dcbb26de1364a154a4afc6bdbd7477657566f"],
    ["tactical-fog", "iterate", "20261217-220003", DEFAULT_TACTICAL_ITERATE_PROMPT_VERSION,
      "bfaaf4bdd2504eebdcba1149d215c3c26fccd938bf7ac61584a79448a4c4b0fd",
      "1933d222745fd9d5d401faed6fd9fd553fbad3ca7a733ff01c473dc6f7807e55"]
  ] as const;
  // Production Public Classic selections (hand-published, never built-in).
  const customPair = [
    ["initial", "20261216-200658", "a227e8fc374083acc2df3476eb106e2b76ad6983c8307b76c5c90d003f32079f"],
    ["iterate", "20261216-200659", "d291781b27bf54802ce820576c60d07d6623cfb3c9f9aaeb267f6a52b1ee4106"]
  ] as const;
  try {
    const initial = new ArenaDatabase(file);
    initial.seedPrompts();
    const headless = initial.createEnvironment();
    const custom = initial.createEnvironment();
    const rollback = initial.createEnvironment();
    initial.close();

    const legacy = new DatabaseSync(file);
    const replace = legacy.prepare(`UPDATE prompts SET version = ?, content = 'shipped',
      content_hash = CASE WHEN env_id = 'public' THEN ? ELSE ? END WHERE game_variant = ? AND kind = ?`);
    for (const [variant, kind, version, , publicHash, headlessHash] of shipped) {
      replace.run(version, publicHash, headlessHash, variant, kind);
    }
    const select = legacy.prepare(`INSERT INTO prompts (env_id,version,game_variant,kind,title,changelog,content,content_hash,is_active,created_at)
      VALUES (?, ?, ?, ?, 'Custom', 'Local', 'custom', ?, 1, '2026-12-16T12:00:00Z')`);
    const deactivate = legacy.prepare("UPDATE prompts SET is_active = 0 WHERE env_id = ? AND game_variant = ? AND kind = ? AND version = ?");
    for (const [kind, version, hash] of customPair) {
      deactivate.run("public", "classic", kind, shipped.find((s) => s[0] === "classic" && s[1] === kind)![2]);
      select.run("public", version, "classic", kind, hash);
    }
    deactivate.run(custom.id, "classic", "initial", "20261217-220000");
    select.run(custom.id, "20261216-200657", "classic", "initial", "f".repeat(64));
    // A deliberate rollback to an older built-in.
    deactivate.run(rollback.id, "tactical-fog", "initial", "20261217-220002");
    select.run(rollback.id, "20261217-150001", "tactical-fog", "initial",
      "a30796ab02d98c1f430c121ba12c57c106b50fe6a2bcd462604fef338b91582f");
    legacy.close();

    const db = new ArenaDatabase(file);
    try {
      await db.seedBuiltins();
      for (const envId of ["public", headless.id]) {
        for (const [variant, kind, previous, next] of shipped) {
          expect(db.getActivePrompt(kind, variant, envId).version, `${envId} ${variant} ${kind}`).toBe(next);
          expect(db.getPrompt(previous, envId)?.content).toBe("shipped");
        }
      }
      for (const [, version] of customPair) expect(db.getPrompt(version)).toMatchObject({ content: "custom", isActive: false });
      expect(db.getActivePrompt("initial", "classic", custom.id).version).toBe("20261216-200657");
      expect(db.getPrompt(DEFAULT_PROMPT_VERSION, custom.id)?.isActive).toBe(false);
      expect(db.getActivePrompt("initial", "tactical-fog", rollback.id).version).toBe("20261217-150001");

      // Re-selecting the custom guide after the upgrade is an operator choice the next restart keeps.
      db.activatePrompt("20261216-200658");
      await db.seedBuiltins();
      expect(db.getActivePrompt().version).toBe("20261216-200658");
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true });
  }
});
