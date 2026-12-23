import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type {
  EnvironmentRecord,
  EvalCli,
  EvalCompetitorRoundState,
  EvalCompetitorSpec,
  EvalExperimentRecord,
  EvalPiCatalog,
  EvalRoundSummary,
  EvalSeat,
  EvalTarget,
  GameVariant,
  MatchParticipant,
  MatchHighlights,
  MatchReplay,
  MatchSummary,
  PromptKind,
  PromptRecord,
  StrategyRecord,
  StrategyTelemetry,
  TournamentPair,
  TournamentSummary,
  ValidationReport
} from "../shared/types.js";
import { ENV_ID_PUBLIC, normalizeEnvId } from "../shared/variants.js";
import { MAX_EVAL_AUTO_RESUMES } from "../shared/evaluation.js";
import { BUILTIN_STRATEGIES } from "../builtins/strategies.js";
import { BUILTIN_TACTICAL_STRATEGIES } from "../builtins/tacticalStrategies.js";
import {
  buildDefaultPromptContent,
  DEFAULT_ITERATE_PROMPT_CHANGELOG,
  DEFAULT_ITERATE_PROMPT_TITLE,
  DEFAULT_ITERATE_PROMPT_VERSION,
  DEFAULT_PROMPT_CHANGELOG,
  DEFAULT_PROMPT_TITLE,
  DEFAULT_PROMPT_VERSION,
  DEFAULT_TACTICAL_ITERATE_PROMPT_CHANGELOG,
  DEFAULT_TACTICAL_ITERATE_PROMPT_TITLE,
  DEFAULT_TACTICAL_ITERATE_PROMPT_VERSION,
  DEFAULT_TACTICAL_PROMPT_CHANGELOG,
  DEFAULT_TACTICAL_PROMPT_TITLE,
  DEFAULT_TACTICAL_PROMPT_VERSION
} from "../builtins/prompts.js";
import { hashCode, validateStrategyCode } from "../sandbox/validator.js";
import { validateTacticalStrategyCode } from "../sandbox/tacticalRunner.js";
import { compactReplayForStorage, hydrateMatchReplay } from "../engine/hydrateReplay.js";
import { extractMatchHighlights } from "../engine/matchHighlights.js";
import { nextUniqueVersion } from "./version.js";

const BUILTIN_VERSION = "20261216-000000";

// Older releases reused timestamps for different public and headless templates.
// Match the stored SHA-256 of the shipped content too: operators use the same version clock.
const PRIOR_GUIDES: Record<string, readonly string[]> = {
  "20261222-000003": [
    "eb3c54db02c105458bb50acec61c1b0278be3f98ae236f932f8e4aebc714b303",
    "d52f871a4334ce1c0138e53a9ccb76f24297d8ffa007bae001771d931e70b53f"
  ],
  "20261222-000002": [
    "41a73cceab68f229a26617e0bd2569eca233470e9bef830546598f4f9640e5a5",
    "6ae839e8af83e6adf3a9c3b63aef80a32231e31250cd91ffe5c9c61f57f41145"
  ],
  "20261222-000001": [
    "96d96ab720fd64b384a0af80b1f86aba53b1235bcbb5410bc81896f4520d8be9",
    "01f3e11497f334cddcd4073cb8e285d8a37f52dccfe3d3b76666eba45ae106cb"
  ],
  "20261222-000000": [
    "f46a4592240aa4e360ea9a312a536d782f1d6e7e096065fafbbe7ccb6b88fb8f",
    "560ac9adfef8ddccf8b5a63e5ed4b24a314544c282e11d8c29d7af83f4a8e4f1"
  ],
  "20261221-000003": [
    "0972db5d459d2ac7a84ee674933e70fccca21e652f7bfc0a24bcbdc5433aea34",
    "ed8f68d3109efef212295bb7fd02dbfe7cba6b5ddf11bd1b2cde8af1adeffb66"
  ],
  "20261221-000002": [
    "f8d5489e8aea8ec0320c98e379853a72b56d7c9e2c527a42b9bc6c5a182a8aa9",
    "5e35f53822ab6487ca3f45468fb05b803e31d69b63b24fdc7217fbaace5565c9"
  ],
  "20261221-000001": [
    "33bea33ef45234c9845e1132c16c9fca1764be7a4c350c98dc6e9d0f2e2e84f9",
    "78bdb14aa4bfef779b40c1e1aa994e0d167bd8f2c70dc0faab98a4d5eed8cda4"
  ],
  "20261221-000000": [
    "22515924ce3d3e07524c1c22f76a8b6e6b92a1193ae880c0891020fa0a910d5d",
    "073337d275602c569fdbcc79003d87e0ebf01af3e4cb0c3062a94a7647393052"
  ],
  "20261220-233003": [
    "0972db5d459d2ac7a84ee674933e70fccca21e652f7bfc0a24bcbdc5433aea34",
    "7991299dc0098f54f4c4d3913a17e6ae15bf7ea64f4323531345781fe0f89f9f"
  ],
  "20261220-233002": [
    "f8d5489e8aea8ec0320c98e379853a72b56d7c9e2c527a42b9bc6c5a182a8aa9",
    "cfc51dfb292f15d1962a9c1878dbadbfa386aa3f71dc5ee09006d59ad359f950"
  ],
  "20261220-233001": [
    "33bea33ef45234c9845e1132c16c9fca1764be7a4c350c98dc6e9d0f2e2e84f9",
    "565c61c09c2e6201944bcfc0d9148274ade2732c3bd4819160b42980f15fd761"
  ],
  "20261220-233000": [
    "22515924ce3d3e07524c1c22f76a8b6e6b92a1193ae880c0891020fa0a910d5d",
    "5ce40b682ac3c0a522c161eb1251bcc4c3ca40ba7ebfc6d72a1366be8999b484"
  ],
  "20261220-230003": [
    "5d21c207cff8229c3eccc956cdf5448125440878636a8649980277659bb2cac3",
    "4e702660b8a8ea9d2fee51d1baf741f0770b930d0482b4f5ff8552a57a33671c"
  ],
  "20261220-230002": [
    "cb2de12621ff4e5eaf05037fb6e64867e1ee1d88dc93eb8b1b7b5a78dcd46adb",
    "d79d794650a52ef636a60c368ad17e0c716127b3928c55f8a2229758ae41f912"
  ],
  "20261220-230001": [
    "55b56fe6f6b8d5ca215c4ce59d89691ecf613572b79d77217a4dfdee2216f78a",
    "ac6b713d8c53128f18dd62488f223d178075679e22dca4bf3877a3438e04875e"
  ],
  "20261220-230000": [
    "2bbc8e5f1ee4a92b8ac60c2623eb2345a97a9ac56383002460201e86d7d63044",
    "ee0eb57e91f57382f5601372a2e880689adae3cd52466f899c7ca2065345b1ea"
  ],
  "20261220-180003": [
    "6ce955a5bd5f7aa5d56597e0dbc44db6005c38e4462e6d3f2b79e58c5b4ce200",
    "50be92f722594dbc46a49697bfcdc4749154f2f2fdfe81270e66c12eb76c1d86"
  ],
  "20261220-180002": [
    "d18406a52fa6146c01f0c313dce5601fca9cb589ee0a4e33bf6757da5ab4036e",
    "7a4ffa860ec59065dd580641762710fc4d854d1218549de2a885182b4423ef0d"
  ],
  "20261220-180001": [
    "0e7a27396e8d6b0130e28673ebef0035fb6f2433d43c8b1616e43bab0d948511",
    "919abda7d24efc4d5cc1647b3a176aa78e21fa606af0e08f519d766f1a1bc34f"
  ],
  "20261220-180000": [
    "e273bd23995372f7ee1defd28631168ce4a43379e02206e77e573db91924d658",
    "88f7de64fa3b1eff63eda4b12d2fda40ff86640ddb8f77865965493a3454281e"
  ],
  "20261220-130003": [
    "870aa2fcd7fa8e33d46fa427717bcd24b45398eeeaa44de1679e6aa9e986a6e6",
    "2076f8edc1d9a3a197b3485c31032a1b97d0b0c873453dab6d9bd8831ed664db"
  ],
  "20261220-130001": [
    "2fccc5a132bcc3384bd28b95c1ba5430b17a09715be0e1f881607fc9951a9bcc",
    "7d928f71232aa1508761beb1e57783533141ab6c8df91b126b5c7f6cf431831b"
  ],
  "20261219-220002": [
    "a156630cf368279a1148b0416b6aabd5d662609dc4cad05dfa74a7a570191b0d",
    "48b3b6e274bd783e3ade4b057942b579b61a5380dd0ac0fc5347e89e7aa91eca"
  ],
  "20261219-220000": [
    "aab7ef0c4b1f621b43a23c2f980cb1b71c9552a3350cc9f8698688de2502a302",
    "c8dfab5fa6b7c95afe940565c152595bab48770ce16bd961deeb037db233cc0e"
  ],
  "20261219-220003": [
    "8793304bb1e1da6107ef083dad47ce01d3c2be6bb860284e15cb5bf204d7e1e1",
    "877d44e40baac3d698406d077f083d1541662accbd44efa63835aa55d0730dca"
  ],
  "20261219-220001": [
    "659f0686166a061aba252a397dff224040a7883322c1b01322b344d664b5adac",
    "5d094038450e63eac913539dfe2518e4d9689b9ee8f689ec68a3b4c2e3c6da16"
  ],
  "20261219-150003": [
    "64aea70e530dc0f8d2bf3983455a6660164dad3da549845d3aa00e18a14a3087",
    "fb2498b606e58ccee2023f305c58a37fda6fa95b0950295a7ca1a1910ce75661"
  ],
  "20261219-150002": [
    "66b7890908f41358af72c2a98d18cf559d749dea596102f6b049c5f27e328e70",
    "ce053b3fd2dab9ace55dcfe47ca02f3e8d5e527107b6f0990b48e7d7a20a0145"
  ],
  "20261219-150001": [
    "d7a713485a592fa9c28f686cee33ced31f2da782380bcf3471c6cb70ad9c2fbc",
    "6bf0b1102dafe6fa23a0e4177bb5703ca16ab7329acbb6019fa901b831d369d4"
  ],
  "20261219-150000": [
    "6fe3aff18f5d7b370f8260054cf00b857d502fda01ba35cb59f4e856edd45faf",
    "afc4a7bccfbe2115481b071d88a44e8d17d2ac2662dd9df93466b1f477cd2f24"
  ],
  "20261218-230003": [
    "c6cdbfc439f3b0619912e622253e490cecb7148cfd0e23a6849eb6c9d42beab5",
    "84794050cfd7c2506ab172c17fb2a68233eb463529341c7b747d97bf1c40c555"
  ],
  "20261218-230002": [
    "666da204baa6b02ef42b19fb648bd95f378c4cfa884320143718d9fc2a32935f",
    "bbb629080ad5157c985b1d3f3499ee877ff3b06ae3fe82c98165d738c1fff906"
  ],
  "20261218-230001": [
    "fb788b81478c7c4d26d3a2385acad068d87db3060874d8f70bcddb2f50258e97",
    "7c8c8f08fcddd09b6ccb526c2df3dd8d95f96b6c6b9d6f34475f233a0b6cee55"
  ],
  "20261218-230000": [
    "4eab33400e936b62e30fb4e99add3e31e42472da2c4a81623568131755950953",
    "080a9d37daf2d8d23f9f6f7d5ee11bc1f88aa9bb266b4d8fde0e3a45928f2ac5"
  ],
  "20261218-120003": [
    "003df13cc049da164f3ade2cb6f5a7399b7ae6e374aeae35dd6be1e39180a02d",
    "9dc4379dec364835bd9a6f59c66318123d6407bb2e2d36137e379a5daf25a3cd"
  ],
  "20261218-120002": [
    "ebe95f6f0502405bf27a6cd5e4f1f92a678de0b97c3caf1fed52a27ce3294ac7",
    "123cb056cb9ae463d4fe1cdcde98b7dd10bf39a78723320ec9afbf566983775c"
  ],
  "20261218-120001": [
    "8e2548f13917a3dff77f8897cd085be7fe68a66154b566336833ce8d7af8f46e",
    "b64e00f292d51425e06f64bd9ca39e06480b27586533c52b9db24612014ef305"
  ],
  "20261218-120000": [
    "d3ab6692c78dbb989e630c4c37a240fec092a409c9a36370ecd3b3f8cf35fa38",
    "1d9a6d3bc4029fcb6a0ee5e01903a9e8afd46b40164cf100fa927995c0f42e99"
  ],
  "20261217-220003": [
    "bfaaf4bdd2504eebdcba1149d215c3c26fccd938bf7ac61584a79448a4c4b0fd",
    "1933d222745fd9d5d401faed6fd9fd553fbad3ca7a733ff01c473dc6f7807e55"
  ],
  "20261217-220002": [
    "ab793f0638043475ae72194adf14c7042ec3268822c8db5a948c529ed2484a49",
    "f21deca545eecf86326c6e5ad53dcbb26de1364a154a4afc6bdbd7477657566f"
  ],
  "20261217-220001": [
    "b41625ff27b9ab51e59c4caedbc14fbaff16946f12afd13f738c7df383933476",
    "736e6fc5baca0345b618dc9afd492b3f51eded410f9e0245a36184df774c3550"
  ],
  "20261217-220000": [
    "913965f93431b253674abee089c51bf7dd1c46c808fa4383f78ad6def67f476e",
    "96843a65fcd044a7dbe5edf3a7836e970fc555ec2c9411a8cb440fecbbc705e9"
  ],
  "20261217-184503": [
    "30ba8c2a60eac231046c27369cd1ab0ec94f5a22c83c912b3a4660f3bab5d93b",
    "c74a2d4a209813f0c7544b5ed986f84cf2d203557d97268d0749fb57798374af"
  ],
  "20261217-184502": [
    "349b3f41039b4edfdf18966af92eb7063d35807f1f2e8a8ed106cafce38c9f22",
    "dc94ee418ebcfd48b1f7a88d6206d21b83db9e7201636445a6b50d42ed443a50"
  ],
  "20261217-184501": [
    "8f5fe45e51c82457b8aaaf4198cba7082b90a0f4ca2d4bcf97c5af53d5d3e41d",
    "3825089f1eb75d0e750a86bfdb0604e98db7c43de3187a90cf2c6c6f3e7e61a9"
  ],
  "20261217-184500": [
    "1b009f9ae9969791bc802d0ce7499ab5f8a572348f4368a5fc42368eda019227",
    "606991dce55802b94d8bc635f8fafba80bc43eebdd4f478797562c36636168c5"
  ],
  "20261217-150001": [
    "577471445f4a6ddd9c7938419b39a7ca248b53315b661724666f9c195183b03f",
    "a30796ab02d98c1f430c121ba12c57c106b50fe6a2bcd462604fef338b91582f"
  ],
  "20261217-150000": [
    "0d9a237c9e8113e60424bce61f18834a9adc0bfd6c86423f4a940a41fa6af90a",
    "715cddb81ddae30ee83e9abf2ab400d3c7e770e21674ebb2ab2091d0abe0970f"
  ],
  "20261216-150001": [
    "10699fbc11364e879e4b60a0330afe5c9608631236a0f64f411492f47da671f0",
    "db3b026bf82e0e65349cc300db76810192b988f028c59f8025e2abaee8c7659b",
    "fc897aeff46b3b28903c6dfaf0d9684b46ecabdcbb2d8c6b454d4b50c7e8a7e4"
  ],
  "20261216-150000": [
    "eab1acae4d7e708da1bb4c11db89be30ee1352921aaf4d4efb02c7b20453e5ca",
    "af7a42ef90539d5ba6e558d70eb24ac02e25057e43a4d9d1f038d6057d13ebb1",
    "9d6232a017f1ae20ec3be1c5263daf357a7ec54d6f6e5fcb907f72c98a97ce73",
    "df6d151fdf5da668b5f6f8d05c1a26fd3fd006b2619e390d5cea3b1dd78996ee",
    "22342470b8f9b83033e15128eba698a9dbb16cfe65d1a0cad8a96721dc527df2",
    "1ac69b76f9aa0624ded430d4f9a23de88a50dee0d709d1494fadb4f9d0149646",
    "1be6205aaadc17d13e92b1c3dedd09397df925848f5a09701ec8cc7fa0821575"
  ],
  "20261216-120000": [
    "31a5fb56e0f774f57eff6ffb130d963fd35a1941773de56322d62fd00555bdce",
    "f873e8a6fd0c0b4d39168d5898d906a5300abdcf80593c024e9d12425f4b3075",
    "a949f9a2bf6ee9ed3c6b7c6a7e1bf2f126e11714ba1767116dc79a37edd85098",
    "f78fc9382328b1389265fe676fb1a4e7fe05479d37a76dc3497334bcd10c2958",
    "d1dac03b576d5e18cf8c35a32bc759a21b5dbee386cebe6824cb1810aa32999e"
  ],
  "20261216-101551": [
    "02c84e77cdb01705c0edf50c02f3a056cfbd831f12a1a96a76b47a4c18f5e57a",
    "b56da757a099f9d8a66d2530658bb9276f54f38f68e33e87f5e95519895dd4e4",
    "232037137acd9ba30a64261eb32d2af9a4c10732e42fa4f017a355b832bb8a53",
    "8395c2676d2721d9251988c4b273fc6827499cb2d91cc7d0eeb551c0996f63a2",
    "f00eb02f62c78704f0d6e96bf354a1a27b3a407b245f8d036c3514f2667b34f0",
    "809ebd2e548d97ec1135c61cbd9ce353a488bd98a49ced4e996b18f36bed65d8",
    "79d53f0cdd7b2225eb3551b535a3f43f941e3d43d3333a5336be8f5aa9114a90",
    "9c73466f3df6ca2777af3d29278bfecd5020fd03a9643938afb8d82f00091ad2"
  ],
  "20261216-083000": ["26947ffe6ff35709f7e2b7586192e57196efa95652cee9d4f5d49e17c937f969"]
};

// Active custom selections the operator approved replacing, keyed by the one built-in release that replaces them.
// A selection older than a shipped guide looks like a rollback, so PRIOR_GUIDES alone cannot upgrade it.
const SUPERSEDED_SELECTIONS: Record<string, Record<string, string>> = {
  "20261222-000004": { "20261216-200658": "a227e8fc374083acc2df3476eb106e2b76ad6983c8307b76c5c90d003f32079f" },
  "20261222-000005": { "20261216-200659": "d291781b27bf54802ce820576c60d07d6623cfb3c9f9aaeb267f6a52b1ee4106" }
};

export { MAX_EVAL_AUTO_RESUMES };

/** Ends a launch its Runner never reported, at the last moment the server heard from that Runner. */
function closeOpenAttempt(task: EvalCompetitorRoundState, lastSeen: string): void {
  delete task.runningSince;
  const open = task.attemptLog?.find(a => !a.endedAt);
  const start = Date.parse(open?.startedAt ?? "");
  if (!open || !Number.isFinite(start)) return;
  const end = Math.max(start, Date.parse(lastSeen));
  open.endedAt = new Date(end).toISOString();
  open.activeSec = Math.round((end - start) / 1000);
  open.reason = "interrupted";
  task.durationSec = (task.durationSec ?? 0) + open.activeSec;
}

const usd8 = (value: number) => Number(value.toFixed(8));

const STRATEGY_SELECT = `
  id, env_id, game_variant, name, model, author, agent_harness, prompt_version, version,
  parent_strategy_id, iteration_round, based_on_tournament_id, iteration_notes,
  description, code, code_hash, is_builtin, validation_json, telemetry_json, seat_id, submitted_at, created_at,
  code_protected, source_strategy_id, source_env_id
`;



export class ArenaDatabase {
  private db: DatabaseSync;
  /** Submission times strictly increase, so the latest resubmission is never a tie. */
  private lastSubmittedMs = 0;
  /** Called after a match is stored without highlights, so the backfill can pick it up. */
  onHighlightsMissing: (() => void) | null = null;
  /** Called with the seats whose keys were just revoked, on every path that revokes one. */
  onSeatsRevoked: ((seatIds: string[]) => void) | null = null;

  constructor(dbPath: string, options: { readOnly?: boolean } = {}) {
    if (options.readOnly) {
      this.db = new DatabaseSync(dbPath, { readOnly: true });
      this.db.exec("PRAGMA busy_timeout = 5000;");
      return;
    }
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS environments (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        blind_mode INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS eval_experiments (
        id TEXT PRIMARY KEY,
        env_id TEXT NOT NULL,
        game_variant TEXT NOT NULL,
        name TEXT NOT NULL,
        status TEXT NOT NULL,
        config_json TEXT NOT NULL,
        state_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_eval_experiments_env ON eval_experiments(env_id);
      CREATE INDEX IF NOT EXISTS idx_eval_experiments_status ON eval_experiments(status, created_at ASC);

      CREATE TABLE IF NOT EXISTS prompts (
        env_id TEXT NOT NULL DEFAULT 'public',
        version TEXT NOT NULL,
        game_variant TEXT NOT NULL DEFAULT 'classic',
        kind TEXT NOT NULL DEFAULT 'initial',
        title TEXT NOT NULL,
        changelog TEXT NOT NULL,
        content TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        is_active INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        PRIMARY KEY (env_id, version)
      );

      CREATE INDEX IF NOT EXISTS idx_prompts_created ON prompts(created_at DESC);

      CREATE TABLE IF NOT EXISTS strategies (
        id TEXT PRIMARY KEY,
        env_id TEXT NOT NULL DEFAULT 'public',
        game_variant TEXT NOT NULL DEFAULT 'classic',
        name TEXT NOT NULL,
        model TEXT NOT NULL DEFAULT 'unknown',
        author TEXT NOT NULL,
        agent_harness TEXT NOT NULL DEFAULT 'web-ui',
        prompt_version TEXT NOT NULL DEFAULT 'manual',
        version TEXT NOT NULL,
        parent_strategy_id TEXT,
        iteration_round INTEGER NOT NULL DEFAULT 1,
        based_on_tournament_id TEXT,
        iteration_notes TEXT NOT NULL DEFAULT '',
        description TEXT NOT NULL,
        code TEXT NOT NULL,
        code_hash TEXT NOT NULL,
        is_builtin INTEGER NOT NULL DEFAULT 0,
        validation_json TEXT NOT NULL,
        telemetry_json TEXT,
        seat_id TEXT,
        submitted_at TEXT,
        created_at TEXT NOT NULL,
        code_protected INTEGER NOT NULL DEFAULT 0,
        source_strategy_id TEXT,
        source_env_id TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_strategies_name ON strategies(name, version DESC);

      CREATE TABLE IF NOT EXISTS eval_seats (
        id TEXT PRIMARY KEY,
        experiment_id TEXT NOT NULL,
        env_id TEXT NOT NULL,
        round INTEGER NOT NULL,
        competitor_key TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        claim_generation INTEGER NOT NULL,
        stamp_json TEXT NOT NULL,
        key_hash TEXT NOT NULL UNIQUE,
        expires_at TEXT NOT NULL,
        revoked_at TEXT,
        created_at TEXT NOT NULL,
        UNIQUE (experiment_id, round, competitor_key, attempt)
      );

      CREATE TABLE IF NOT EXISTS matches (
        id TEXT PRIMARY KEY,
        env_id TEXT NOT NULL DEFAULT 'public',
        game_variant TEXT NOT NULL DEFAULT 'classic',
        tournament_id TEXT,
        seed INTEGER NOT NULL,
        mode TEXT NOT NULL,
        participants_json TEXT NOT NULL,
        winner_strategy_id TEXT,
        winner_name TEXT,
        outcome TEXT NOT NULL,
        total_ticks INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL,
        replay_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_matches_created ON matches(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_matches_tournament ON matches(tournament_id);

      CREATE TABLE IF NOT EXISTS tournaments (
        id TEXT PRIMARY KEY,
        env_id TEXT NOT NULL DEFAULT 'public',
        game_variant TEXT NOT NULL DEFAULT 'classic',
        name TEXT NOT NULL,
        mode TEXT NOT NULL,
        strategy_ids_json TEXT NOT NULL,
        seeds_json TEXT NOT NULL,
        swap_seats INTEGER NOT NULL,
        status TEXT NOT NULL,
        summary_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_tournaments_created ON tournaments(created_at DESC);
    `);

    const evalCols = this.db.prepare("PRAGMA table_info(eval_experiments)").all();
    if (!evalCols.some((column) => column.name === "claim_key")) {
      this.db.exec("ALTER TABLE eval_experiments ADD COLUMN claim_key TEXT;");
    }
    this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_eval_claim ON eval_experiments(claim_key);");

    const matchCols = this.db.prepare("PRAGMA table_info(matches)").all();
    if (!matchCols.some((column) => column.name === "highlights_json")) {
      this.db.exec("ALTER TABLE matches ADD COLUMN highlights_json TEXT;");
    }
    if (!matchCols.some((column) => column.name === "worker_id")) {
      this.db.exec("ALTER TABLE matches ADD COLUMN worker_id TEXT;");
    }
    // highlights_json follows the large replay column, so finding missing rows needs this index.
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS idx_matches_missing_highlights ON matches(created_at) WHERE highlights_json IS NULL;"
    );

    // Ensure 'public' environment always exists
    this.db
      .prepare(
        `INSERT OR IGNORE INTO environments (id, label, blind_mode, created_at)
         VALUES ('public', 'Public Arena', 0, ?)`
      )
      .run(new Date().toISOString());

    // Safe forward migration for legacy prompts table -> composite PK (env_id, version)
    const pCols = this.db.prepare("PRAGMA table_info(prompts)").all() as Array<{ name: string; pk: number }>;
    const pColNames = new Set(pCols.map((c) => c.name));
    if (!pColNames.has("env_id")) {
      if (!pColNames.has("kind")) {
        this.db.exec("ALTER TABLE prompts ADD COLUMN kind TEXT NOT NULL DEFAULT 'initial';");
      }
      if (!pColNames.has("game_variant")) {
        this.db.exec("ALTER TABLE prompts ADD COLUMN game_variant TEXT NOT NULL DEFAULT 'classic';");
      }
      this.db.exec(`
        BEGIN TRANSACTION;
        CREATE TABLE prompts_v2 (
          env_id TEXT NOT NULL DEFAULT 'public',
          version TEXT NOT NULL,
          game_variant TEXT NOT NULL DEFAULT 'classic',
          kind TEXT NOT NULL DEFAULT 'initial',
          title TEXT NOT NULL,
          changelog TEXT NOT NULL,
          content TEXT NOT NULL,
          content_hash TEXT NOT NULL,
          is_active INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          PRIMARY KEY (env_id, version)
        );
        INSERT INTO prompts_v2 (env_id, version, game_variant, kind, title, changelog, content, content_hash, is_active, created_at)
        SELECT 'public', version, game_variant, kind, title, changelog, content, content_hash, is_active, created_at
        FROM prompts;
        DROP TABLE prompts;
        ALTER TABLE prompts_v2 RENAME TO prompts;
        CREATE INDEX IF NOT EXISTS idx_prompts_created ON prompts(created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_prompts_env_var ON prompts(env_id, game_variant, kind);
        COMMIT;
      `);
    } else {
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_prompts_env_var ON prompts(env_id, game_variant, kind);");
    }

    // Safe forward migration for strategies table
    const cols = this.db.prepare("PRAGMA table_info(strategies)").all() as Array<{ name: string }>;
    const colNames = new Set(cols.map((c) => c.name));
    if (!colNames.has("env_id")) {
      this.db.exec("ALTER TABLE strategies ADD COLUMN env_id TEXT NOT NULL DEFAULT 'public';");
    }
    if (!colNames.has("game_variant")) {
      this.db.exec("ALTER TABLE strategies ADD COLUMN game_variant TEXT NOT NULL DEFAULT 'classic';");
    }
    if (!colNames.has("model")) {
      this.db.exec("ALTER TABLE strategies ADD COLUMN model TEXT NOT NULL DEFAULT 'unknown';");
    }
    if (!colNames.has("prompt_version")) {
      this.db.exec("ALTER TABLE strategies ADD COLUMN prompt_version TEXT NOT NULL DEFAULT 'manual';");
    }
    if (!colNames.has("agent_harness")) {
      this.db.exec("ALTER TABLE strategies ADD COLUMN agent_harness TEXT NOT NULL DEFAULT 'web-ui';");
    }
    if (!colNames.has("parent_strategy_id")) {
      this.db.exec("ALTER TABLE strategies ADD COLUMN parent_strategy_id TEXT;");
    }
    if (!colNames.has("iteration_round")) {
      this.db.exec("ALTER TABLE strategies ADD COLUMN iteration_round INTEGER NOT NULL DEFAULT 1;");
    }
    if (!colNames.has("based_on_tournament_id")) {
      this.db.exec("ALTER TABLE strategies ADD COLUMN based_on_tournament_id TEXT;");
    }
    if (!colNames.has("iteration_notes")) {
      this.db.exec("ALTER TABLE strategies ADD COLUMN iteration_notes TEXT NOT NULL DEFAULT '';");
    }
    if (!colNames.has("telemetry_json")) {
      this.db.exec("ALTER TABLE strategies ADD COLUMN telemetry_json TEXT;");
    }
    if (!colNames.has("seat_id")) {
      this.db.exec("ALTER TABLE strategies ADD COLUMN seat_id TEXT;");
    }
    if (!colNames.has("submitted_at")) {
      this.db.exec("ALTER TABLE strategies ADD COLUMN submitted_at TEXT;");
    }
    if (!colNames.has("code_protected")) {
      this.db.exec("ALTER TABLE strategies ADD COLUMN code_protected INTEGER NOT NULL DEFAULT 0;");
    }
    if (!colNames.has("source_strategy_id")) {
      this.db.exec("ALTER TABLE strategies ADD COLUMN source_strategy_id TEXT;");
    }
    if (!colNames.has("source_env_id")) {
      this.db.exec("ALTER TABLE strategies ADD COLUMN source_env_id TEXT;");
    }
    const latest = this.db.prepare("SELECT max(coalesce(submitted_at, created_at)) AS at FROM strategies").get() as { at: string | null };
    this.lastSubmittedMs = Date.parse(latest.at ?? "") || 0;

    // Safe forward migration for matches & tournaments env_id + game_variant
    const mCols = new Set(
      (this.db.prepare("PRAGMA table_info(matches)").all() as Array<{ name: string }>).map((c) => c.name)
    );
    if (!mCols.has("env_id")) {
      this.db.exec("ALTER TABLE matches ADD COLUMN env_id TEXT NOT NULL DEFAULT 'public';");
    }
    if (!mCols.has("game_variant")) {
      this.db.exec("ALTER TABLE matches ADD COLUMN game_variant TEXT NOT NULL DEFAULT 'classic';");
    }
    const tCols = new Set(
      (this.db.prepare("PRAGMA table_info(tournaments)").all() as Array<{ name: string }>).map((c) => c.name)
    );
    if (!tCols.has("env_id")) {
      this.db.exec("ALTER TABLE tournaments ADD COLUMN env_id TEXT NOT NULL DEFAULT 'public';");
    }
    if (!tCols.has("game_variant")) {
      this.db.exec("ALTER TABLE tournaments ADD COLUMN game_variant TEXT NOT NULL DEFAULT 'classic';");
    }
    // Written once: an explicit pair list as [i, j, ...seeds] rows indexing strategy_ids_json.
    if (!tCols.has("pairs_json")) {
      this.db.exec("ALTER TABLE tournaments ADD COLUMN pairs_json TEXT;");
    }

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_strategies_env_var ON strategies(env_id, game_variant);
      CREATE INDEX IF NOT EXISTS idx_matches_env_var ON matches(env_id, game_variant, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_tournaments_env_var ON tournaments(env_id, game_variant, created_at DESC);
      UPDATE strategies
      SET model = 'builtin',
          prompt_version = 'builtin',
          agent_harness = 'builtin',
          version = CASE WHEN CAST(version AS TEXT) = '1' THEN '${BUILTIN_VERSION}' ELSE CAST(version AS TEXT) END
      WHERE is_builtin = 1 AND (model = 'unknown' OR CAST(version AS TEXT) = '1');
    `);
  }

  // ---- Environments ----

  getEnvironment(envId: string): EnvironmentRecord | null {
    const id = normalizeEnvId(envId);
    const row = this.db
      .prepare("SELECT id, label, blind_mode, created_at FROM environments WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      label: String(row.label),
      blindMode: Boolean(row.blind_mode),
      createdAt: String(row.created_at)
    };
  }

  createEnvironment(input?: { id?: string; label?: string; blindMode?: boolean }): EnvironmentRecord {
    const id = input?.id ? normalizeEnvId(input.id) : crypto.randomBytes(32).toString("hex");
    const existing = this.getEnvironment(id);
    if (existing) return existing;

    const label = (input?.label || "").trim() || `Isolated Eval ${id.slice(0, 8)}`;
    const blindMode = input?.blindMode ?? id !== ENV_ID_PUBLIC;
    const createdAt = new Date().toISOString();

    this.db
      .prepare(
        `INSERT INTO environments (id, label, blind_mode, created_at)
         VALUES (?, ?, ?, ?)`
      )
      .run(id, label, blindMode ? 1 : 0, createdAt);

    // Seed isolated prompt copies for this environment so prompts are strictly env-scoped
    this.seedPrompts(id);

    return { id, label, blindMode, createdAt };
  }

  isBlindEnvironment(envId: string): boolean {
    const env = this.getEnvironment(envId);
    if (!env) return envId !== ENV_ID_PUBLIC;
    return env.blindMode;
  }

  // ---- Prompt Seeding & Management (Env-Scoped) ----

  seedPrompts(envId: string = ENV_ID_PUBLIC): void {
    const cleanEnv = normalizeEnvId(envId);
    const isHeadlessEnv = cleanEnv !== ENV_ID_PUBLIC;
    const seedOne = (
      variant: GameVariant,
      kind: PromptKind,
      defaultVer: string,
      title: string,
      changelog: string
    ) => {
      const content = buildDefaultPromptContent(variant, kind, isHeadlessEnv);
      const hash = hashCode(content);
      const rows = this.db.prepare(
        "SELECT version, game_variant, kind, content_hash, is_active FROM prompts WHERE env_id = ? ORDER BY version DESC"
      ).all(cleanEnv);
      const scoped = rows.filter(row => row.game_variant === variant && row.kind === kind);
      if (scoped.some(row => row.content_hash === hash)) return;
      // Newest first: support skipped releases without overriding a deliberate rollback.
      const previousDefault = scoped.find(row => PRIOR_GUIDES[String(row.version)]?.includes(String(row.content_hash)));
      const active = scoped.find(row => row.is_active);
      const approved = active && SUPERSEDED_SELECTIONS[defaultVer]?.[String(active.version)] === String(active.content_hash);
      const activate = !active || active === previousDefault || approved;
      const existingVersions = new Set(rows.map(row => String(row.version)));
      const ver = existingVersions.has(defaultVer) ? nextUniqueVersion(existingVersions) : defaultVer;
      this.db
        .prepare(
          `INSERT INTO prompts (env_id, version, game_variant, kind, title, changelog, content, content_hash, is_active, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(cleanEnv, ver, variant, kind, title, changelog, content, hash, activate ? 1 : 0, new Date().toISOString());
      if (activate && active) {
        this.db.prepare("UPDATE prompts SET is_active = 0 WHERE env_id = ? AND version = ?")
          .run(cleanEnv, active.version);
      }
    };

    const adaptTitle = (raw: string) => (isHeadlessEnv ? `${raw} [Headless Auto Eval]` : raw);

    seedOne(
      "classic",
      "initial",
      DEFAULT_PROMPT_VERSION,
      adaptTitle(DEFAULT_PROMPT_TITLE),
      DEFAULT_PROMPT_CHANGELOG
    );
    seedOne(
      "classic",
      "iterate",
      DEFAULT_ITERATE_PROMPT_VERSION,
      adaptTitle(DEFAULT_ITERATE_PROMPT_TITLE),
      DEFAULT_ITERATE_PROMPT_CHANGELOG
    );
    seedOne(
      "tactical-fog",
      "initial",
      DEFAULT_TACTICAL_PROMPT_VERSION,
      adaptTitle(DEFAULT_TACTICAL_PROMPT_TITLE),
      DEFAULT_TACTICAL_PROMPT_CHANGELOG
    );
    seedOne(
      "tactical-fog",
      "iterate",
      DEFAULT_TACTICAL_ITERATE_PROMPT_VERSION,
      adaptTitle(DEFAULT_TACTICAL_ITERATE_PROMPT_TITLE),
      DEFAULT_TACTICAL_ITERATE_PROMPT_CHANGELOG
    );
  }

  async seedBuiltins(): Promise<void> {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const row of this.db.prepare("SELECT id FROM environments").all()) {
        this.seedPrompts(String(row.id));
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    const existing = this.db.prepare("SELECT id FROM strategies WHERE is_builtin = 1").all() as Array<{ id: string }>;
    const existingIds = new Set(existing.map((r) => r.id));

    for (const spec of BUILTIN_STRATEGIES) {
      if (existingIds.has(spec.id)) continue;
      const report = await validateStrategyCode(spec.code);
      this.db
        .prepare(
          `INSERT INTO strategies (id, env_id, game_variant, name, model, author, agent_harness, prompt_version, version, parent_strategy_id, iteration_round, based_on_tournament_id, iteration_notes, description, code, code_hash, is_builtin, validation_json, created_at)
           VALUES (?, 'public', 'classic', ?, 'builtin', ?, 'builtin', 'builtin', ?, NULL, 1, NULL, '', ?, ?, ?, 1, ?, ?)`
        )
        .run(
          spec.id,
          spec.name,
          spec.author,
          BUILTIN_VERSION,
          spec.description,
          spec.code,
          report.codeHash,
          JSON.stringify(report),
          new Date().toISOString()
        );
    }

    for (const spec of BUILTIN_TACTICAL_STRATEGIES) {
      if (existingIds.has(spec.id)) continue;
      const report = await validateTacticalStrategyCode(spec.code);
      this.db
        .prepare(
          `INSERT INTO strategies (id, env_id, game_variant, name, model, author, agent_harness, prompt_version, version, parent_strategy_id, iteration_round, based_on_tournament_id, iteration_notes, description, code, code_hash, is_builtin, validation_json, created_at)
           VALUES (?, 'public', 'tactical-fog', ?, 'builtin', ?, 'builtin', 'builtin', ?, NULL, 1, NULL, '', ?, ?, ?, 1, ?, ?)`
        )
        .run(
          spec.id,
          spec.name,
          spec.author,
          BUILTIN_VERSION,
          spec.description,
          spec.code,
          report.codeHash,
          JSON.stringify(report),
          new Date().toISOString()
        );
    }
  }

  listPrompts(kind?: PromptKind, variant: GameVariant = "classic", envId: string = ENV_ID_PUBLIC): PromptRecord[] {
    const cleanEnv = normalizeEnvId(envId);
    const where: string[] = ["p.env_id = ?", "p.game_variant = ?"];
    const params: string[] = [cleanEnv, variant];
    if (kind) {
      where.push("p.kind = ?");
      params.push(kind);
    }
    const rows = this.db
      .prepare(
        `SELECT p.env_id, p.version, p.game_variant, p.kind, p.title, p.changelog, p.content, p.content_hash, p.is_active, p.created_at,
                (SELECT COUNT(*) FROM strategies s WHERE s.env_id = p.env_id AND s.prompt_version = p.version) AS strategy_count
         FROM prompts p
         WHERE ${where.join(" AND ")}
         ORDER BY p.version DESC`
      )
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapPrompt(r));
  }

  getActivePrompt(
    kind: PromptKind = "initial",
    variant: GameVariant = "classic",
    envId: string = ENV_ID_PUBLIC
  ): PromptRecord {
    const cleanEnv = normalizeEnvId(envId);
    const row = this.db
      .prepare(
        `SELECT p.env_id, p.version, p.game_variant, p.kind, p.title, p.changelog, p.content, p.content_hash, p.is_active, p.created_at,
                (SELECT COUNT(*) FROM strategies s WHERE s.env_id = p.env_id AND s.prompt_version = p.version) AS strategy_count
         FROM prompts p
         WHERE p.env_id = ? AND p.game_variant = ? AND p.kind = ? AND p.is_active = 1
         ORDER BY p.version DESC
         LIMIT 1`
      )
      .get(cleanEnv, variant, kind) as Record<string, unknown> | undefined;
    if (row) return this.mapPrompt(row);
    const list = this.listPrompts(kind, variant, cleanEnv);
    if (list.length > 0) return list[0];
    this.seedPrompts(cleanEnv);
    return this.listPrompts(kind, variant, cleanEnv)[0];
  }

  getPrompt(version: string, envId: string = ENV_ID_PUBLIC): PromptRecord | null {
    const cleanEnv = normalizeEnvId(envId);
    const row = this.db
      .prepare(
        `SELECT p.env_id, p.version, p.game_variant, p.kind, p.title, p.changelog, p.content, p.content_hash, p.is_active, p.created_at,
                (SELECT COUNT(*) FROM strategies s WHERE s.env_id = p.env_id AND s.prompt_version = p.version) AS strategy_count
         FROM prompts p
         WHERE p.env_id = ? AND p.version = ?`
      )
      .get(cleanEnv, version) as Record<string, unknown> | undefined;
    return row ? this.mapPrompt(row) : null;
  }

  createPrompt(input: {
    envId?: string;
    gameVariant?: GameVariant;
    kind?: PromptKind;
    title: string;
    changelog: string;
    content: string;
    activate?: boolean;
  }): PromptRecord {
    const cleanEnv = normalizeEnvId(input.envId);
    const gameVariant: GameVariant = input.gameVariant === "tactical-fog" ? "tactical-fog" : "classic";
    const kind: PromptKind = input.kind === "iterate" ? "iterate" : "initial";
    const existingRows = this.db
      .prepare("SELECT version FROM prompts WHERE env_id = ?")
      .all(cleanEnv) as Array<{ version: string }>;
    const version = nextUniqueVersion(new Set(existingRows.map((r) => r.version)));
    const contentHash = hashCode(input.content);
    const createdAt = new Date().toISOString();
    const activate = input.activate !== false;

    if (activate) {
      this.db
        .prepare("UPDATE prompts SET is_active = 0 WHERE env_id = ? AND game_variant = ? AND kind = ?")
        .run(cleanEnv, gameVariant, kind);
    }

    this.db
      .prepare(
        `INSERT INTO prompts (env_id, version, game_variant, kind, title, changelog, content, content_hash, is_active, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        cleanEnv,
        version,
        gameVariant,
        kind,
        input.title.trim(),
        input.changelog.trim(),
        input.content,
        contentHash,
        activate ? 1 : 0,
        createdAt
      );

    return {
      envId: cleanEnv,
      version,
      gameVariant,
      kind,
      title: input.title.trim(),
      changelog: input.changelog.trim(),
      content: input.content,
      contentHash,
      isActive: activate,
      strategyCount: 0,
      createdAt
    };
  }

  activatePrompt(version: string, envId: string = ENV_ID_PUBLIC): PromptRecord | null {
    const cleanEnv = normalizeEnvId(envId);
    const found = this.getPrompt(version, cleanEnv);
    if (!found) return null;
    this.db
      .prepare("UPDATE prompts SET is_active = 0 WHERE env_id = ? AND game_variant = ? AND kind = ?")
      .run(cleanEnv, found.gameVariant, found.kind);
    this.db.prepare("UPDATE prompts SET is_active = 1 WHERE env_id = ? AND version = ?").run(cleanEnv, version);
    return this.getPrompt(version, cleanEnv);
  }

  // ---- Strategies (Built-ins are shared across all envs; custom strategies are strictly env-isolated) ----

  listStrategies(filters?: {
    envId?: string;
    gameVariant?: GameVariant;
    promptVersion?: string;
    model?: string;
  }): StrategyRecord[] {
    const cleanEnv = normalizeEnvId(filters?.envId);
    const where: string[] = ["(is_builtin = 1 OR env_id = ?)"];
    const params: string[] = [cleanEnv];
    if (filters?.gameVariant) {
      where.push("game_variant = ?");
      params.push(filters.gameVariant);
    }
    if (filters?.promptVersion) {
      where.push("prompt_version = ?");
      params.push(filters.promptVersion);
    }
    if (filters?.model) {
      where.push("lower(model) = lower(?)");
      params.push(filters.model);
    }
    const rows = this.db
      .prepare(
        `SELECT ${STRATEGY_SELECT}
         FROM strategies
         WHERE ${where.join(" AND ")}
         ORDER BY is_builtin DESC, created_at DESC`
      )
      .all(...params) as Array<Record<string, unknown>>;
    const strategies = rows.map((r) => this.mapStrategy(r));
    const replaced = strategies.some((s) => s.seatId) ? this.supersededStrategies(cleanEnv) : null;
    if (!replaced?.size) return strategies;
    return strategies.map((s) => (replaced.has(s.id) ? { ...s, supersededBy: replaced.get(s.id) } : s));
  }

  /**
   * Seat submissions another submission of the same task replaced, mapped to the one that counts: the task's own
   * pick once it submitted, before that its latest submission, as the Runner's reconcile picks.
   */
  private supersededStrategies(envId: string): Map<string, string> {
    const rows = this.db.prepare(
      `SELECT s.id, e.experiment_id, e.round, e.competitor_key FROM strategies s JOIN eval_seats e ON e.id = s.seat_id
       WHERE s.env_id = ? ORDER BY coalesce(s.submitted_at, s.created_at), s.id`
    ).all(envId) as Array<{ id: string; experiment_id: string; round: number; competitor_key: string }>;
    const byTask = new Map<string, { experimentId: string; round: number; competitorKey: string; ids: string[] }>();
    for (const r of rows) {
      const key = `${r.experiment_id}\n${r.round}\n${r.competitor_key}`;
      const group = byTask.get(key) ?? { experimentId: r.experiment_id, round: Number(r.round), competitorKey: r.competitor_key, ids: [] };
      group.ids.push(r.id);
      byTask.set(key, group);
    }
    const experiments = new Map<string, EvalExperimentRecord | null>();
    const out = new Map<string, string>();
    for (const { experimentId, round, competitorKey, ids } of byTask.values()) {
      if (ids.length < 2) continue;
      if (!experiments.has(experimentId)) experiments.set(experimentId, this.getEvalExperiment(experimentId));
      const task = experiments.get(experimentId)?.rounds.find((r) => r.round === round)?.tasks
        .find((t) => t.competitorKey === competitorKey);
      const counted = task?.status === "submitted" && task.strategyId && ids.includes(task.strategyId)
        ? task.strategyId
        : ids[ids.length - 1];
      for (const id of ids) if (id !== counted) out.set(id, counted);
    }
    return out;
  }

  getStrategy(id: string, envId?: string): StrategyRecord | null {
    const row = this.db
      .prepare(`SELECT ${STRATEGY_SELECT} FROM strategies WHERE id = ?`)
      .get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    const mapped = this.mapStrategy(row);
    if (envId && !mapped.isBuiltin && mapped.envId !== normalizeEnvId(envId)) {
      return null;
    }
    return mapped;
  }

  createStrategy(input: {
    envId?: string;
    gameVariant?: GameVariant;
    name: string;
    model: string;
    author: string;
    agentHarness: string;
    promptVersion: string;
    parentStrategyId?: string | null;
    basedOnTournamentId?: string | null;
    iterationNotes?: string;
    description: string;
    code: string;
    validation: ValidationReport;
    telemetry?: StrategyTelemetry | null;
    seatId?: string | null;
    iterationRound?: number;
  }): { record: StrategyRecord; duplicate: boolean } {
    const cleanEnv = normalizeEnvId(input.envId);
    const gameVariant: GameVariant = input.gameVariant === "tactical-fog" ? "tactical-fog" : "classic";
    const cleanName = input.name.trim();
    const parent = input.parentStrategyId ? this.getStrategy(input.parentStrategyId, cleanEnv) : null;
    const cleanModel = input.model.trim();
    const cleanHarness = input.agentHarness.trim() || "api";
    const cleanPromptVersion = input.promptVersion.trim();
    const cleanParentId = parent ? parent.id : null;
    const cleanTourId = input.basedOnTournamentId?.trim() || null;
    const seatId = input.seatId ?? null;
    // Same code under different provenance or seat is a new record, so a mislabeled receipt never absorbs a corrected one.
    const existingSame = this.db
      .prepare(
        `SELECT ${STRATEGY_SELECT}
         FROM strategies WHERE env_id = ? AND game_variant = ? AND lower(name) = lower(?) AND code_hash = ?
           AND model = ? AND agent_harness = ? AND prompt_version = ?
           AND parent_strategy_id IS ? AND based_on_tournament_id IS ? AND seat_id IS ? LIMIT 1`
      )
      .get(
        cleanEnv, gameVariant, cleanName, input.validation.codeHash,
        cleanModel, cleanHarness, cleanPromptVersion, cleanParentId, cleanTourId, seatId
      ) as Record<string, unknown> | undefined;

    if (existingSame) {
      // A resubmission is the newest submission even when it repeats an earlier record.
      const submittedAt = this.submissionTime();
      this.db.prepare("UPDATE strategies SET submitted_at = ? WHERE id = ?").run(submittedAt, existingSame.id as string);
      return { record: { ...this.mapStrategy(existingSame), submittedAt }, duplicate: true };
    }

    const iterationRound = input.iterationRound ?? (parent ? parent.iterationRound + 1 : 1);

    const existingVersions = this.db
      .prepare("SELECT version FROM strategies WHERE env_id = ? AND game_variant = ? AND lower(name) = lower(?)")
      .all(cleanEnv, gameVariant, cleanName) as Array<{ version: string }>;
    const version = nextUniqueVersion(new Set(existingVersions.map((r) => String(r.version))));

    const id = `strat-${crypto.randomUUID()}`;
    const createdAt = this.submissionTime();
    const cleanAuthor = input.author.trim() || "Anonymous";
    const cleanDesc = input.description.trim();
    const cleanIterNotes = (input.iterationNotes || "").trim();
    const telemetryJson = input.telemetry ? JSON.stringify(input.telemetry) : null;

    this.db
      .prepare(
        `INSERT INTO strategies (id, env_id, game_variant, name, model, author, agent_harness, prompt_version, version, parent_strategy_id, iteration_round, based_on_tournament_id, iteration_notes, description, code, code_hash, is_builtin, validation_json, telemetry_json, seat_id, submitted_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        cleanEnv,
        gameVariant,
        cleanName,
        cleanModel,
        cleanAuthor,
        cleanHarness,
        cleanPromptVersion,
        version,
        cleanParentId,
        iterationRound,
        cleanTourId,
        cleanIterNotes,
        cleanDesc,
        input.code,
        input.validation.codeHash,
        JSON.stringify(input.validation),
        telemetryJson,
        seatId,
        createdAt,
        createdAt
      );

    return {
      record: {
        id,
        envId: cleanEnv,
        gameVariant,
        name: cleanName,
        model: cleanModel,
        author: cleanAuthor,
        agentHarness: cleanHarness,
        promptVersion: cleanPromptVersion,
        version,
        parentStrategyId: cleanParentId,
        iterationRound,
        basedOnTournamentId: cleanTourId,
        iterationNotes: cleanIterNotes,
        description: cleanDesc,
        code: input.code,
        codeHash: input.validation.codeHash,
        isBuiltin: false,
        codeProtected: false,
        validation: input.validation,
        telemetry: input.telemetry ?? null,
        seatId,
        submittedAt: createdAt,
        createdAt
      },
      duplicate: false
    };
  }

  updateStrategyTelemetry(id: string, telemetry: StrategyTelemetry): StrategyRecord | null {
    const existing = this.getStrategy(id);
    if (!existing) return null;
    const merged: StrategyTelemetry = { ...(existing.telemetry || {}), ...telemetry };
    this.db.prepare("UPDATE strategies SET telemetry_json = ? WHERE id = ?").run(JSON.stringify(merged), id);
    return this.getStrategy(id);
  }

  updateStrategyMetadata(
    id: string,
    patch: {
      name?: string;
      model?: string;
      author?: string;
      agentHarness?: string;
      description?: string;
      iterationNotes?: string;
    },
    envId?: string
  ): { record: StrategyRecord | null; error?: string } {
    const existing = this.getStrategy(id, envId);
    if (!existing) return { record: null, error: "Strategy not found." };
    if (existing.isBuiltin) {
      return { record: null, error: "Built-in benchmark strategies cannot be modified." };
    }

    const nextName = patch.name !== undefined ? patch.name.trim() : existing.name;
    const nextModel = patch.model !== undefined ? patch.model.trim() : existing.model;
    const nextAuthor = patch.author !== undefined ? patch.author.trim() : existing.author;
    const nextHarness = patch.agentHarness !== undefined ? patch.agentHarness.trim() : existing.agentHarness;
    const nextDesc = patch.description !== undefined ? patch.description.trim() : existing.description;
    const nextNotes = patch.iterationNotes !== undefined ? patch.iterationNotes.trim() : existing.iterationNotes;

    if (!nextName || nextName.length > 48) {
      return { record: null, error: "Strategy name must be 1-48 characters." };
    }
    if (!nextModel || nextModel.length > 64) {
      return { record: null, error: "Model identifier must be 1-64 characters." };
    }

    this.db
      .prepare(
        `UPDATE strategies
         SET name = ?, model = ?, author = ?, agent_harness = ?, description = ?, iteration_notes = ?
         WHERE id = ?`
      )
      .run(nextName, nextModel, nextAuthor || "Anonymous", nextHarness || "api", nextDesc, nextNotes, id);

    return { record: this.getStrategy(id) };
  }

  /** A protected strategy goes only when an admin asked (`allowProtected`), so no other caller removes one by accident. */
  deleteStrategy(id: string, envId?: string, options: { allowProtected?: boolean } = {}): { deleted: boolean; reason?: string } {
    const rec = this.getStrategy(id, envId);
    if (!rec) return { deleted: false, reason: "Strategy not found." };
    if (rec.isBuiltin) return { deleted: false, reason: "Built-in benchmark strategies cannot be deleted." };
    if (rec.codeProtected && !options.allowProtected) {
      return { deleted: false, reason: "Protected strategies can only be deleted by an environment admin." };
    }
    const pending = this.db.prepare(`
      SELECT 1 FROM tournaments t, json_each(t.strategy_ids_json) seat
      WHERE t.env_id = ? AND t.status IN ('queued', 'running') AND seat.value = ? LIMIT 1
    `).get(rec.envId, id);
    if (pending) return { deleted: false, reason: "This strategy is entered in an active tournament." };
    const experiment = this.getEvalExperimentByEnv(rec.envId);
    if (experiment && ["queued", "running", "pausing", "paused", "awaiting_budget", "awaiting_provider", "evaluating"].includes(experiment.status) &&
        experiment.rounds.some(round => round.tasks.some(task => task.strategyId === id))) {
      return { deleted: false, reason: "This strategy is needed by an active experiment." };
    }
    this.db.prepare("DELETE FROM strategies WHERE id = ?").run(id);
    return { deleted: true };
  }

  /** Whether the environment has a protected strategy of this name, which only an admin may reuse. */
  protectedNameTaken(envId: string, gameVariant: GameVariant, name: string, exceptId?: string): boolean {
    return Boolean(this.db.prepare(
      `SELECT 1 FROM strategies WHERE env_id = ? AND game_variant = ? AND lower(name) = lower(?) AND code_protected = 1
         AND id IS NOT ? LIMIT 1`
    ).get(normalizeEnvId(envId), gameVariant, name.trim(), exceptId ?? null));
  }

  /**
   * Copies strategies from any environment into `envId` as new records without lineage, all or none.
   * A protected copy drops the iteration notes, which can describe or quote the hidden code.
   * A source already copied there with the same protection returns that copy, so a rerun creates nothing.
   */
  importStrategies(
    envId: string,
    items: Array<{ sourceStrategyId: string; name?: string; author?: string; description?: string }>,
    protect: boolean
  ): { items: Array<{ strategy: StrategyRecord; created: boolean }> } | { status: number; error: string } {
    const cleanEnv = normalizeEnvId(envId);
    const findCopy = this.db.prepare(
      `SELECT ${STRATEGY_SELECT} FROM strategies
       WHERE env_id = ? AND source_strategy_id = ? AND source_env_id = ? AND code_protected = ? LIMIT 1`
    );
    const nameTaken = this.db.prepare(
      "SELECT 1 FROM strategies WHERE (is_builtin = 1 OR env_id = ?) AND game_variant = ? AND lower(name) = lower(?) LIMIT 1"
    );
    const insert = this.db.prepare(
      `INSERT INTO strategies (id, env_id, game_variant, name, model, author, agent_harness, prompt_version, version, parent_strategy_id,
         iteration_round, based_on_tournament_id, iteration_notes, description, code, code_hash, is_builtin, validation_json,
         telemetry_json, seat_id, submitted_at, created_at, code_protected, source_strategy_id, source_env_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 1, NULL, ?, ?, ?, ?, 0, ?, NULL, NULL, ?, ?, ?, ?, ?)`
    );
    this.db.exec("BEGIN IMMEDIATE");
    const fail = (status: number, error: string) => {
      this.db.exec("ROLLBACK");
      return { status, error };
    };
    try {
      const out: Array<{ strategy: StrategyRecord; created: boolean }> = [];
      for (const item of items) {
        const source = this.getStrategy(item.sourceStrategyId);
        if (!source) return fail(404, `Source strategy not found: ${item.sourceStrategyId}`);
        if (source.isBuiltin) return fail(400, `Built-in strategies cannot be imported: ${source.id}`);
        const copy = findCopy.get(cleanEnv, source.id, source.envId, protect ? 1 : 0) as Record<string, unknown> | undefined;
        if (copy) {
          out.push({ strategy: this.mapStrategy(copy), created: false });
          continue;
        }
        const name = item.name?.trim() || source.name;
        if (nameTaken.get(cleanEnv, source.gameVariant, name)) {
          return fail(409, `A ${source.gameVariant} strategy named '${name}' already exists in this environment.`);
        }
        const id = `strat-${crypto.randomUUID()}`;
        const at = this.submissionTime();
        insert.run(
          id, cleanEnv, source.gameVariant, name, source.model, item.author?.trim() || source.author, source.agentHarness,
          source.promptVersion, source.version, protect ? "" : source.iterationNotes, item.description?.trim() ?? source.description,
          source.code, source.codeHash, JSON.stringify(source.validation), at, at, protect ? 1 : 0, source.id, source.envId
        );
        out.push({ strategy: this.getStrategy(id)!, created: true });
      }
      this.db.exec("COMMIT");
      return { items: out };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  // ---- Matches & Tournaments (Strictly Env-Scoped) ----

  saveMatch(input: {
    envId?: string;
    gameVariant?: GameVariant;
    tournamentId?: string | null;
    mode: string;
    replay: MatchReplay;
    durationMs: number;
    /** Computed by the producer from the full replay; a compact replay without them is backfilled later. */
    highlights?: MatchHighlights | null;
    workerId?: string | null;
  }): MatchSummary {
    const cleanEnv = normalizeEnvId(input.envId);
    const gameVariant: GameVariant =
      input.gameVariant === "tactical-fog" || input.replay.variant === "tactical-fog"
        ? "tactical-fog"
        : "classic";
    const id = `match-${crypto.randomUUID()}`;
    const createdAt = new Date().toISOString();
    const winnerParticipant =
      input.replay.winnerSeat !== null ? input.replay.participants[input.replay.winnerSeat] : null;
    const winnerLabel = winnerParticipant ? `${winnerParticipant.name} (${winnerParticipant.version})` : null;

    const compact =
      (gameVariant === "tactical-fog"
        ? (input.replay.tacticalFrames?.length ?? 0) === 0
        : (input.replay.frames?.length ?? 0) === 0) && Boolean(input.replay.actionTape);
    // Hydrating here would re-simulate the match on the request thread.
    const highlights = input.highlights ?? (compact ? null : extractMatchHighlights(input.replay));

    const storedReplay = compactReplayForStorage(input.replay);
    this.db
      .prepare(
        `INSERT INTO matches (id, env_id, game_variant, tournament_id, seed, mode, participants_json, winner_strategy_id, winner_name, outcome, total_ticks, duration_ms, highlights_json, worker_id, replay_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        cleanEnv,
        gameVariant,
        input.tournamentId ?? null,
        input.replay.seed,
        input.mode,
        JSON.stringify(input.replay.participants),
        input.replay.winnerStrategyId,
        winnerLabel,
        input.replay.outcome,
        input.replay.totalTicks,
        input.durationMs,
        highlights ? JSON.stringify(highlights) : null,
        input.workerId ?? null,
        JSON.stringify(storedReplay),
        createdAt
      );

    if (!highlights) this.onHighlightsMissing?.();
    return {
      id,
      envId: cleanEnv,
      gameVariant,
      tournamentId: input.tournamentId ?? null,
      seed: input.replay.seed,
      mode: input.mode,
      participants: input.replay.participants,
      winnerStrategyId: input.replay.winnerStrategyId,
      winnerName: winnerLabel,
      outcome: input.replay.outcome,
      totalTicks: input.replay.totalTicks,
      durationMs: input.durationMs,
      ...(highlights ? { highlights } : {}),
      ...(input.workerId ? { workerId: input.workerId } : {}),
      createdAt
    };
  }

  /** Newest first; `before` (the last match of the previous page) pages back through older matches. */
  listMatches(
    limit = 50,
    variant?: GameVariant,
    envId: string = ENV_ID_PUBLIC,
    before?: { createdAt: string; id: string }
  ): MatchSummary[] {
    // Separate statements keep idx_matches_env_var usable; id breaks createdAt ties so no row is skipped.
    const where = ["env_id = ?"];
    const args: Array<string | number> = [normalizeEnvId(envId)];
    if (variant) {
      where.push("game_variant = ?");
      args.push(variant);
    }
    if (before) {
      where.push("(created_at < ? OR (created_at = ? AND id < ?))");
      args.push(before.createdAt, before.createdAt, before.id);
    }
    const rows = this.db
      .prepare(
        `SELECT id, env_id, game_variant, tournament_id, seed, mode, participants_json, winner_strategy_id, winner_name, outcome, total_ticks, duration_ms, highlights_json, created_at
         FROM matches WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT ?`
      )
      .all(...args, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapMatchSummary(r));
  }

  listMatchIdsMissingHighlights(limit: number): string[] {
    return (this.db
      .prepare("SELECT id FROM matches WHERE highlights_json IS NULL ORDER BY created_at DESC LIMIT ?")
      .all(limit) as Array<{ id: string }>).map((r) => r.id);
  }

  /** Re-simulates a stored replay; null when it cannot be hydrated, so the backfill does not retry it. */
  computeMatchHighlights(id: string): MatchHighlights | null {
    const row = this.db.prepare("SELECT replay_json FROM matches WHERE id = ?").get(id) as
      | { replay_json: string }
      | undefined;
    if (!row) return null;
    try {
      return extractMatchHighlights(hydrateMatchReplay(JSON.parse(row.replay_json) as MatchReplay));
    } catch {
      return null;
    }
  }

  /** Stores JSON null for a replay that could not be hydrated, which leaves the summary without highlights. */
  setMatchHighlights(id: string, highlights: MatchHighlights | null): void {
    this.db
      .prepare("UPDATE matches SET highlights_json = ? WHERE id = ? AND highlights_json IS NULL")
      .run(JSON.stringify(highlights), id);
  }

  listMatchesByTournament(tournamentId: string, envId?: string): MatchSummary[] {
    const rows = envId
      ? (this.db
          .prepare(
            `SELECT id, env_id, game_variant, tournament_id, seed, mode, participants_json, winner_strategy_id, winner_name, outcome, total_ticks, duration_ms, highlights_json, worker_id, created_at
             FROM matches WHERE env_id = ? AND tournament_id = ? ORDER BY created_at ASC`
          )
          .all(normalizeEnvId(envId), tournamentId) as Array<Record<string, unknown>>)
      : (this.db
          .prepare(
            `SELECT id, env_id, game_variant, tournament_id, seed, mode, participants_json, winner_strategy_id, winner_name, outcome, total_ticks, duration_ms, highlights_json, worker_id, created_at
             FROM matches WHERE tournament_id = ? ORDER BY created_at ASC`
          )
          .all(tournamentId) as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapMatchSummary(r));
  }

  /** A tournament's duels as seat 0, seat 1, seed and seat 0's result, in a fixed order and without the rest of each row. */
  listTournamentGames(tournamentId: string): Array<{ a: string; b: string; seed: number; scoreA: number }> {
    return (this.db.prepare(
      `SELECT json_extract(participants_json, '$[0].strategyId') AS a, json_extract(participants_json, '$[1].strategyId') AS b,
              seed, CASE WHEN outcome != 'win' THEN 0.5
                         WHEN winner_strategy_id = json_extract(participants_json, '$[0].strategyId') THEN 1 ELSE 0 END AS scoreA
       FROM matches WHERE tournament_id = ? AND json_array_length(participants_json) = 2
       ORDER BY seed, a, b, id`
    ).all(tournamentId) as Array<{ a: string; b: string; seed: number; scoreA: number }>);
  }

  /** Summaries only (no replay JSON), newest first, so analysis can total every match cheaply. */
  listMatchSummariesForStrategy(
    strategyId: string,
    tournamentId?: string,
    envId?: string,
    gameVariant?: GameVariant
  ): MatchSummary[] {
    const where: string[] = ["participants_json LIKE ?"];
    const params: string[] = [`%"strategyId":"${strategyId}"%`];
    if (envId) {
      where.push("env_id = ?");
      params.push(normalizeEnvId(envId));
    }
    if (gameVariant) {
      where.push("game_variant = ?");
      params.push(gameVariant);
    }
    if (tournamentId) {
      where.push("tournament_id = ?");
      params.push(tournamentId);
    }
    const rows = this.db
      .prepare(
        `SELECT id, env_id, game_variant, tournament_id, seed, mode, participants_json, winner_strategy_id, winner_name, outcome, total_ticks, duration_ms, created_at
         FROM matches
         WHERE ${where.join(" AND ")}
         ORDER BY created_at DESC`
      )
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapMatchSummary(r));
  }

  /** `tournamentIds` limits the count to those tournaments' games. */
  countMatches(variant: GameVariant, envId: string, tournamentIds?: readonly string[]): number {
    const only = tournamentIds ? ` AND tournament_id IN (${tournamentIds.map(() => "?").join(", ") || "NULL"})` : "";
    const row = this.db.prepare(`SELECT COUNT(*) AS n FROM matches WHERE env_id = ? AND game_variant = ?${only}`)
      .get(normalizeEnvId(envId), variant, ...(tournamentIds ?? [])) as { n: number };
    return Number(row.n);
  }

  /** `tournamentIds` limits the games to those tournaments'. */
  *listAllMatchesForRatings(
    variant: GameVariant, envId: string, tournamentIds?: readonly string[]
  ): Iterable<Pick<MatchSummary, "participants" | "outcome" | "winnerStrategyId">> {
    const only = tournamentIds ? ` AND tournament_id IN (${tournamentIds.map(() => "?").join(", ") || "NULL"})` : "";
    const rows = this.db.prepare(
      `SELECT participants_json, winner_strategy_id, outcome FROM matches WHERE env_id = ? AND game_variant = ?${only}`
    ).iterate(normalizeEnvId(envId), variant, ...(tournamentIds ?? []));
    for (const row of rows) {
      yield {
        participants: JSON.parse(String(row.participants_json)),
        winnerStrategyId: row.winner_strategy_id ? String(row.winner_strategy_id) : null,
        outcome: row.outcome === "win" ? "win" : "draw"
      };
    }
  }

  /** Leaves the replay unread, so serving a replay never parses it on the request thread. */
  getMatchSummary(id: string, envId?: string): MatchSummary | null {
    const row = this.db
      .prepare(
        `SELECT id, env_id, game_variant, tournament_id, seed, mode, participants_json, winner_strategy_id, winner_name, outcome, total_ticks, duration_ms, highlights_json, worker_id, created_at
         FROM matches WHERE id = ?`
      )
      .get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    const summary = this.mapMatchSummary(row);
    return envId && summary.envId !== normalizeEnvId(envId) ? null : summary;
  }

  getMatchReplayJson(id: string): string | null {
    const row = this.db.prepare("SELECT replay_json FROM matches WHERE id = ?").get(id) as { replay_json: string } | undefined;
    return row ? String(row.replay_json) : null;
  }

  getMatch(id: string, envId?: string): { summary: MatchSummary; replay: MatchReplay } | null {
    const row = this.db
      .prepare(
        `SELECT id, env_id, game_variant, tournament_id, seed, mode, participants_json, winner_strategy_id, winner_name, outcome, total_ticks, duration_ms, highlights_json, worker_id, replay_json, created_at
         FROM matches WHERE id = ?`
      )
      .get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    const summary = this.mapMatchSummary(row);
    if (envId && summary.envId !== normalizeEnvId(envId)) return null;
    return {
      summary,
      replay: JSON.parse(String(row.replay_json)) as MatchReplay
    };
  }

  /** A pair list is stored once beside the summary, and its seeds join seeds_json so every later draw avoids them. */
  saveTournament(summary: TournamentSummary, pairs: TournamentPair[] | null = null): void {
    const cleanEnv = normalizeEnvId(summary.envId);
    const normalized: TournamentSummary = { ...summary, envId: cleanEnv };
    const at = new Map(normalized.strategyIds.map((id, i) => [id, i]));
    const rows = pairs?.map(({ a, b, seeds }) => {
      if (!at.has(a) || !at.has(b)) throw new Error(`Pair ${a} - ${b} is not among the tournament's strategies.`);
      return [at.get(a)!, at.get(b)!, ...seeds];
    });
    this.db
      .prepare(
        `INSERT INTO tournaments (id, env_id, game_variant, name, mode, strategy_ids_json, seeds_json, swap_seats, status, summary_json, created_at, pairs_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        normalized.id,
        cleanEnv,
        normalized.gameVariant || "classic",
        normalized.name,
        normalized.mode,
        JSON.stringify(normalized.strategyIds),
        JSON.stringify(pairs ? pairs.flatMap((pair) => pair.seeds) : normalized.seeds),
        normalized.swapSeats ? 1 : 0,
        normalized.status,
        JSON.stringify(normalized),
        normalized.createdAt,
        rows ? JSON.stringify(rows) : null
      );
  }

  /** The explicit pair list a tournament was created with, or null for a full round-robin. */
  getTournamentPairs(id: string): TournamentPair[] | null {
    const row = this.db.prepare("SELECT strategy_ids_json, pairs_json FROM tournaments WHERE id = ?")
      .get(id) as { strategy_ids_json: string; pairs_json: string | null } | undefined;
    if (!row?.pairs_json) return null;
    const ids = JSON.parse(row.strategy_ids_json) as string[];
    return (JSON.parse(row.pairs_json) as number[][]).map(([i, j, ...seeds]) => ({ a: ids[i], b: ids[j], seeds }));
  }

  updateTournament(summary: TournamentSummary): void {
    this.db
      .prepare("UPDATE tournaments SET status = ?, summary_json = ? WHERE id = ?")
      .run(summary.status, JSON.stringify(summary), summary.id);
  }

  /** Without matchIds, which would dominate every list of large tournaments. */
  listTournaments(limit = 25, variant?: GameVariant, envId: string = ENV_ID_PUBLIC): TournamentSummary[] {
    const cleanEnv = normalizeEnvId(envId);
    const summary = "json_remove(summary_json, '$.matchIds') AS summary_json";
    const rows = variant
      ? (this.db
          .prepare(
            `SELECT ${summary} FROM tournaments WHERE env_id = ? AND game_variant = ? ORDER BY created_at DESC LIMIT ?`
          )
          .all(cleanEnv, variant, limit) as Array<{ summary_json: string }>)
      : (this.db
          .prepare(`SELECT ${summary} FROM tournaments WHERE env_id = ? ORDER BY created_at DESC LIMIT ?`)
          .all(cleanEnv, limit) as Array<{ summary_json: string }>);
    return rows.map((r) => this.normalizeTournament(JSON.parse(r.summary_json) as TournamentSummary));
  }

  /** These tournaments of one environment, without matchIds. */
  listTournamentsById(ids: string[], envId: string): TournamentSummary[] {
    if (!ids.length) return [];
    const rows = this.db.prepare(`SELECT json_remove(summary_json, '$.matchIds') AS summary_json FROM tournaments
      WHERE env_id = ? AND id IN (${ids.map(() => "?").join(", ")}) ORDER BY created_at DESC`)
      .all(normalizeEnvId(envId), ...ids) as Array<{ summary_json: string }>;
    return rows.map((r) => this.normalizeTournament(JSON.parse(r.summary_json) as TournamentSummary));
  }

  listAllInterruptedTournaments(): TournamentSummary[] {
    const rows = this.db
      .prepare(
        "SELECT summary_json FROM tournaments WHERE status IN ('queued', 'running') ORDER BY created_at DESC"
      )
      .all() as Array<{ summary_json: string }>;
    return rows.map((r) => this.normalizeTournament(JSON.parse(r.summary_json) as TournamentSummary));
  }

  listTournamentSeeds(envId: string): number[] {
    const rows = this.db.prepare("SELECT seeds_json FROM tournaments WHERE env_id = ?")
      .all(normalizeEnvId(envId)) as Array<{ seeds_json: string }>;
    return rows.flatMap((r) => JSON.parse(r.seeds_json) as number[]);
  }

  /** Seeds of every tournament and manual match of the environment, which no server draw repeats. */
  listUsedSeeds(envId: string): number[] {
    const manual = this.db.prepare("SELECT seed FROM matches WHERE tournament_id IS NULL AND env_id = ?")
      .all(normalizeEnvId(envId)) as Array<{ seed: number }>;
    return [...this.listTournamentSeeds(envId), ...manual.map((r) => Number(r.seed))];
  }

  /** Status and error only, for pollers: a large tournament's summary runs to megabytes. */
  getTournamentStatus(id: string): Pick<TournamentSummary, "status" | "errorMessage"> | null {
    const row = this.db
      .prepare("SELECT status, json_extract(summary_json, '$.errorMessage') AS error FROM tournaments WHERE id = ?")
      .get(id) as { status: TournamentSummary["status"]; error: string | null } | undefined;
    return row ? { status: row.status, errorMessage: row.error } : null;
  }

  getTournament(id: string, envId?: string): TournamentSummary | null {
    const row = this.db
      .prepare("SELECT env_id, summary_json FROM tournaments WHERE id = ?")
      .get(id) as { env_id: string; summary_json: string } | undefined;
    if (!row) return null;
    if (envId && row.env_id !== normalizeEnvId(envId)) return null;
    return this.normalizeTournament({
      ...(JSON.parse(row.summary_json) as TournamentSummary),
      envId: row.env_id
    });
  }

  // ---- Automated Evaluation Experiments ----

  createEvalExperiment(input: {
    name: string;
    targetRunnerId?: string;
    gameVariant: GameVariant;
    totalRounds: number;
    feedbackGamesPerStrategy: number;
    finalGamesPerStrategy: number;
    finalSeedsPerPair: number;
    swapSeats: boolean;
    concurrency: number;
    sandboxCpus: number;
    sandboxMemoryGb: number;
    timeoutSec: number;
    maxTotalCostUsd: number;
    competitors: EvalCompetitorSpec[];
    piCatalog?: EvalPiCatalog;
  }): EvalExperimentRecord {
    const env = this.createEnvironment({ label: input.name, blindMode: true });
    const id = `eval-${crypto.randomUUID()}`;
    const now = new Date().toISOString();

    // Disambiguate strategyName when multiple competitors share (cli, model) by including effort / suffix
    const skillTag = (c: EvalCompetitorSpec) => (c.skills?.length ? "+Skill" : "");
    const baseTag = (c: EvalCompetitorSpec) => `${formatHarnessTag(c.cli)}-${formatModelTag(c.model)}${skillTag(c)}`;
    const baseTagCounts = new Map<string, number>();
    for (const c of input.competitors) {
      const base = baseTag(c);
      baseTagCounts.set(base, (baseTagCounts.get(base) || 0) + 1);
    }

    const rounds: EvalRoundSummary[] = [];
    for (let r = 1; r <= input.totalRounds; r++) {
      const usedNames = new Set<string>();
      rounds.push({
        round: r,
        status: "pending",
        tournamentId: null,
        tournamentName: null,
        startedAt: null,
        finishedAt: null,
        tasks: input.competitors.map((c) => {
          const effort = (c.reasoningEffort || "high").trim();
          const base = baseTag(c);
          const needsEffort = (baseTagCounts.get(base) || 0) > 1;
          const effortSuffix = needsEffort
            ? `-${effort.replace(/[^a-zA-Z0-9]/g, "").slice(0, 6)}`
            : "";
          // Trim the model tag, never +Skill or the round: a name must show its arm and differ between rounds.
          const head = `${formatHarnessTag(c.cli)}-`;
          const tail = `${skillTag(c)}${effortSuffix}`;
          const named = (suffix: string) =>
            `${head}${formatModelTag(c.model).slice(0, Math.max(0, 48 - head.length - tail.length - suffix.length))}${tail}${suffix}`;
          let candidateName = named(`-R${r}`);
          let dupIdx = 2;
          while (usedNames.has(candidateName.toLowerCase())) {
            candidateName = named(`-${dupIdx++}-R${r}`);
          }
          usedNames.add(candidateName.toLowerCase());
          return {
            round: r,
            competitorKey: c.key,
            cli: c.cli,
            harnessProfile: c.harnessProfile,
            ...(c.skills && { skills: c.skills }),
            model: c.model,
            reasoningEffort: effort,
            strategyName: candidateName,
            status: "queued",
            strategyId: null,
            parentStrategyId: null,
            startedAt: null,
            finishedAt: null,
            durationSec: null,
            costUsd: null,
            inputTokens: null,
            outputTokens: null,
            cacheHitRate: null,
            effortsObserved: [],
            summary: "",
            error: null
          };
        })
      });
    }

    const record: EvalExperimentRecord = {
      id,
      executionTarget: input.targetRunnerId ? "local" : "cloud",
      targetRunnerId: input.targetRunnerId,
      envId: env.id,
      gameVariant: input.gameVariant,
      name: input.name.trim() || `Auto Eval ${env.id.slice(0, 8)}`,
      status: "queued",
      totalRounds: input.totalRounds,
      currentRound: 1,
      feedbackGamesPerStrategy: input.feedbackGamesPerStrategy,
      finalGamesPerStrategy: input.finalGamesPerStrategy,
      finalSeedsPerPair: input.finalSeedsPerPair,
      swapSeats: input.swapSeats,
      concurrency: input.concurrency,
      sandboxCpus: input.sandboxCpus,
      sandboxMemoryGb: input.sandboxMemoryGb,
      cpuRevision: 0,
      cpuStatus: "applied",
      timeoutSec: input.timeoutSec,
      maxTotalCostUsd: input.maxTotalCostUsd,
      competitors: input.competitors,
      piCatalog: input.piCatalog,
      promptVersions: {
        initial: this.getActivePrompt("initial", input.gameVariant, env.id).version,
        iterate: this.getActivePrompt("iterate", input.gameVariant, env.id).version
      },
      rounds,
      totalCostUsd: 0,
      runnerId: null,
      errorMessage: null,
      createdAt: now,
      updatedAt: now
    };

    this.db
      .prepare(
        `INSERT INTO eval_experiments (id, env_id, game_variant, name, status, config_json, state_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        record.id,
        record.envId,
        record.gameVariant,
        record.name,
        record.status,
        JSON.stringify({
          executionTarget: record.executionTarget,
          targetRunnerId: record.targetRunnerId,
          totalRounds: record.totalRounds,
          feedbackGamesPerStrategy: record.feedbackGamesPerStrategy,
          finalGamesPerStrategy: record.finalGamesPerStrategy,
          finalSeedsPerPair: record.finalSeedsPerPair,
          swapSeats: record.swapSeats,
          concurrency: record.concurrency,
          sandboxCpus: record.sandboxCpus,
          sandboxMemoryGb: record.sandboxMemoryGb,
          timeoutSec: record.timeoutSec,
          maxTotalCostUsd: record.maxTotalCostUsd,
          competitors: record.competitors,
          piCatalog: record.piCatalog
        }),
        JSON.stringify(record),
        now,
        now
      );

    return record;
  }

  getEvalExperiment(id: string): EvalExperimentRecord | null {
    const row = this.db
      .prepare("SELECT state_json FROM eval_experiments WHERE id = ?")
      .get(id) as { state_json: string } | undefined;
    return row ? (JSON.parse(row.state_json) as EvalExperimentRecord) : null;
  }

  listEvalExperiments(limit = 30): EvalExperimentRecord[] {
    const rows = this.db
      .prepare("SELECT state_json FROM eval_experiments ORDER BY created_at DESC LIMIT ?")
      .all(limit) as Array<{ state_json: string }>;
    return rows.map((r) => JSON.parse(r.state_json) as EvalExperimentRecord);
  }

  listEvalExperimentsByStatus(...statuses: Array<EvalExperimentRecord["status"]>): EvalExperimentRecord[] {
    const rows = this.db
      .prepare(`SELECT state_json FROM eval_experiments WHERE status IN (${statuses.map(() => "?").join(", ")}) ORDER BY created_at`)
      .all(...statuses) as Array<{ state_json: string }>;
    return rows.map((r) => JSON.parse(r.state_json) as EvalExperimentRecord);
  }

  /** Ended experiments whose final evaluation still counts as running, so its tournaments can be stopped. */
  listEndedEvalExperimentsWithRunningFinal(): EvalExperimentRecord[] {
    const rows = this.db.prepare(`SELECT state_json FROM eval_experiments WHERE status IN ('failed', 'cancelled')
      AND json_extract(state_json, '$.finalEvaluation.status') = 'running' ORDER BY created_at`).all() as Array<{ state_json: string }>;
    return rows.map((r) => JSON.parse(r.state_json) as EvalExperimentRecord);
  }

  /** Every strategy one Auto Eval competitor's seats submitted in an experiment, all rounds and attempts. */
  competitorStrategyIds(experimentId: string, competitorKey: string): Set<string> {
    const rows = this.db.prepare(
      `SELECT s.id FROM strategies s JOIN eval_seats e ON e.id = s.seat_id WHERE e.experiment_id = ? AND e.competitor_key = ?`
    ).all(experimentId, competitorKey) as Array<{ id: string }>;
    return new Set(rows.map((r) => r.id));
  }

  getEvalExperimentByEnv(envId: string): EvalExperimentRecord | null {
    const row = this.db
      .prepare("SELECT state_json FROM eval_experiments WHERE env_id = ? ORDER BY created_at DESC LIMIT 1")
      .get(normalizeEnvId(envId)) as { state_json: string } | undefined;
    return row ? (JSON.parse(row.state_json) as EvalExperimentRecord) : null;
  }

  heartbeatEvalExperiment(id: string, runnerId: string, generation = 0) {
    const result = this.db.prepare(
      `UPDATE eval_experiments SET updated_at = ? WHERE id = ? AND status IN ('running', 'pausing')
       AND json_extract(state_json, '$.runnerId') = ?
       AND coalesce(json_extract(state_json, '$.claimGeneration'), 0) = ?
       RETURNING status, json_extract(state_json, '$.sandboxCpus') AS sandboxCpus,
                 json_extract(state_json, '$.cpuRevision') AS cpuRevision`
    ).get(new Date().toISOString(), id, runnerId, generation);
    if (result) return { id, ...result };
    const exp = this.getEvalExperiment(id);
    if (!exp || exp.runnerId !== runnerId || (exp.claimGeneration ?? 0) !== generation) {
      return { id, status: "failed", claimLost: true, errorMessage: "Inactive claim." };
    }
    return { id, status: exp.status, errorMessage: exp.errorMessage };
  }

  /** Only Cloud may auto-resume; a lost Local claim always needs a new operator decision. */
  recoverInterruptedEvalExperiments(staleMs: number, localOnly = false): number {
    const cutoff = new Date(Date.now() - staleMs).toISOString();
    const rows = this.db
      .prepare(`SELECT state_json, updated_at FROM eval_experiments WHERE status IN ('running', 'pausing') AND updated_at <= ?
        AND (? = 0 OR json_extract(state_json, '$.executionTarget') = 'local')`)
      .all(cutoff, Number(localOnly)) as Array<{ state_json: string; updated_at: string }>;
    let recovered = 0;
    for (const r of rows) {
      const exp = JSON.parse(r.state_json) as EvalExperimentRecord;
      const resumes = exp.autoResumes ?? 0;
      // Past the cap a silent Cloud claim waits for an operator instead of failing for good.
      const unavailable = exp.unavailableModels?.length || exp.unavailableProfiles?.length || exp.unavailableSkills?.length;
      const capped = exp.status === "running" && exp.executionTarget !== "local" && !unavailable &&
        resumes >= MAX_EVAL_AUTO_RESUMES;
      const park = exp.status === "pausing" || exp.executionTarget === "local" || capped
        ? "paused" : unavailable ? "awaiting_provider" : null;
      for (const rd of exp.rounds) {
        if (rd.status === "coding") rd.status = park ?? "pending";
        for (const t of rd.tasks) {
          if (t.status !== "coding") continue;
          closeOpenAttempt(t, r.updated_at);
          // A requeued claim accepts no late report, so the killed attempt's spend stays unknown.
          t.costPending = true;
          t.costIncomplete = true;
          exp.costIncomplete = true;
          t.status = "queued";
          t.retryPending = true;
          t.summary = `Interrupted by a runner or server restart on attempt ${t.attempts ?? 1}; resumes in its kept workspace.`;
        }
      }
      if (park) {
        exp.status = park;
        if (capped) exp.errorMessage = `Paused after ${resumes} automatic resumes. Resume it from the Console to continue.`;
        this.saveEvalExperiment(exp);
        recovered++;
        continue;
      }
      exp.status = "queued";
      exp.runnerId = null;
      exp.autoResumes = resumes + 1;
      exp.errorMessage = null;
      exp.updatedAt = new Date().toISOString();
      const result = this.db
        .prepare(
          "UPDATE eval_experiments SET status = 'queued', claim_key = NULL, state_json = ?, updated_at = ? WHERE id = ? AND status = 'running'"
        )
        .run(JSON.stringify(exp), exp.updatedAt, exp.id);
      if (result.changes) {
        this.revokeEvalSeats(exp.id);
        recovered++;
      }
    }
    return recovered;
  }

  /** A clean stop hands the claim back now, without using an automatic resume. */
  releaseEvalExperiment(existing: EvalExperimentRecord, incoming: EvalExperimentRecord): EvalExperimentRecord {
    const park = existing.executionTarget === "local" || existing.status === "pausing"
      ? "paused" : incoming.unavailableModels?.length || incoming.unavailableProfiles?.length || incoming.unavailableSkills?.length
        ? "awaiting_provider" : null;
    const released: EvalExperimentRecord = {
      ...incoming,
      status: park ?? "queued",
      runnerId: park ? existing.runnerId : null,
      autoResumes: existing.autoResumes,
      cpuRevision: existing.cpuRevision,
      sandboxCpus: existing.sandboxCpus,
      sandboxMemoryGb: existing.sandboxMemoryGb,
      ...serverOwnedEvalFields(existing),
      cpuStatus: "applied",
      errorMessage: null,
      // An accepted tournament stays attached: compute may finish it while the claim is away.
      rounds: incoming.rounds.map(round =>
        round.status === "coding" || (park && round.status === "tournament") ? { ...round, status: park ?? "pending" } : round)
    };
    if (park) {
      this.saveEvalExperiment(released);
      return released;
    }
    released.updatedAt = new Date().toISOString();
    this.db.prepare("UPDATE eval_experiments SET status = 'queued', claim_key = NULL, state_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(released), released.updatedAt, released.id);
    this.revokeEvalSeats(released.id);
    return released;
  }

  claimNextQueuedEvalExperiment(
    runnerId: string, key?: string, approvedId?: string, piCatalog?: EvalPiCatalog, skillClis: EvalCli[] = []
  ): EvalExperimentRecord | null {
    // Match the server-normalized catalog even on a receipt replay. Older runners cannot execute profiles.
    const catalog = piCatalog ? JSON.stringify(piCatalog) : null;
    const claimKey = key ? JSON.stringify(approvedId ? ["local", runnerId, approvedId, key] : [runnerId, key]) : null;
    if (claimKey) {
      const prior = this.db.prepare("SELECT id, status FROM eval_experiments WHERE claim_key = ?").get(claimKey);
      if (prior) {
        const exp = prior.status === "running" ? this.getEvalExperiment(String(prior.id)) : null;
        return exp?.piCatalog && JSON.stringify(exp.piCatalog) !== catalog ? null : exp;
      }
    }
    // The receipt and the state transition must survive a dropped HTTP response together.
    const now = new Date().toISOString();
    const row = this.db.prepare(`
      UPDATE eval_experiments SET status = 'running', claim_key = ?, updated_at = ?,
        state_json = json_set(state_json, '$.status', 'running', '$.runnerId', ?, '$.updatedAt', ?, '$.cpuStatus', 'applied',
          '$.claimGeneration', coalesce(json_extract(state_json, '$.claimGeneration'), -1) + 1)
      WHERE id = (SELECT id FROM eval_experiments WHERE status = 'queued'
      AND (json_extract(state_json, '$.piCatalog') IS NULL OR json_extract(state_json, '$.piCatalog') = ?)
      -- Skill seats go only to a claimant that declared skill support for their harness; older Runners declare none.
      AND NOT EXISTS (
        SELECT 1 FROM json_each(state_json, '$.competitors') seat
        WHERE coalesce(json_array_length(seat.value, '$.skills'), 0) > 0
        AND json_extract(seat.value, '$.cli') NOT IN (SELECT value FROM json_each(?))
      ) AND (
        (? IS NULL AND coalesce(json_extract(state_json, '$.executionTarget'), 'cloud') = 'cloud') OR
        (id = ? AND json_extract(state_json, '$.executionTarget') = 'local'
          AND json_extract(state_json, '$.targetRunnerId') = ?
          AND NOT EXISTS (
            SELECT 1 FROM eval_experiments active WHERE active.status IN ('running', 'pausing')
            AND json_extract(active.state_json, '$.executionTarget') = 'local'
            AND json_extract(active.state_json, '$.runnerId') = ?
          ))
      ) ORDER BY created_at, rowid LIMIT 1)
      RETURNING state_json
    `).get(claimKey, now, runnerId, now, catalog, JSON.stringify(skillClis), approvedId ?? null, approvedId ?? null, runnerId, runnerId);
    return row ? JSON.parse(String(row.state_json)) : null;
  }

  setEvalCpuLimit(exp: EvalExperimentRecord, cpus: number): void {
    exp.sandboxCpus = cpus;
    exp.cpuRevision = (exp.cpuRevision ?? 0) + 1;
    exp.cpuStatus = exp.status === "running" ? "pending" : "applied";
    exp.updatedAt = new Date().toISOString();
    // A control edit isn't proof of a live worker. Don't extend the lease of a running claim.
    this.db.prepare(`UPDATE eval_experiments SET state_json = ?,
      config_json = json_set(config_json, '$.sandboxCpus', ?),
      updated_at = CASE WHEN status = 'running' THEN updated_at ELSE ? END WHERE id = ?`)
      .run(JSON.stringify(exp), cpus, exp.updatedAt, exp.id);
  }

  resumeEvalExperiment(exp: EvalExperimentRecord, newBudget: number, concurrency = exp.concurrency): EvalExperimentRecord | null {
    if (exp.status !== "awaiting_budget" && exp.status !== "awaiting_provider" && exp.status !== "paused") return null;
    if (exp.status !== "awaiting_budget" && newBudget !== exp.maxTotalCostUsd) return null;
    const now = new Date().toISOString();
    const resumed: EvalExperimentRecord = {
      ...exp,
      maxTotalCostUsd: newBudget,
      concurrency,
      cpuStatus: "applied",
      status: "queued",
      runnerId: null,
      errorMessage: null,
      updatedAt: now,
      rounds: exp.rounds.map(round => round.status === exp.status ? { ...round, status: "pending" } : round)
    };
    delete resumed.unavailableModels;
    delete resumed.unavailableProfiles;
    delete resumed.unavailableSkills;
    // An old tab or a retried click cannot add the same money twice.
    const result = this.db.prepare(`
      UPDATE eval_experiments SET status = 'queued', state_json = ?, updated_at = ?,
        config_json = json_set(config_json, '$.maxTotalCostUsd', ?, '$.concurrency', ?)
      WHERE id = ? AND status = ? AND updated_at = ? AND json_extract(state_json, '$.maxTotalCostUsd') = ?
    `).run(JSON.stringify(resumed), now, newBudget, concurrency, exp.id, exp.status, exp.updatedAt, exp.maxTotalCostUsd);
    return result.changes ? resumed : null;
  }

  cancelEvalExperiment(exp: EvalExperimentRecord): void {
    const { updated_at: lastSeen } = this.db.prepare("SELECT updated_at FROM eval_experiments WHERE id = ?")
      .get(exp.id) as { updated_at: string };
    exp.status = "cancelled";
    exp.errorMessage = "Cancelled by user.";
    for (const round of exp.rounds) {
      if (round.status === "completed" || round.status === "failed") continue;
      round.status = "cancelled";
      for (const task of round.tasks) {
        if (task.status === "coding") {
          // A live Runner reports the real end with its final bill; a silent one leaves this estimate.
          closeOpenAttempt(task, lastSeen);
          // An open bill is unsettled even when earlier attempts already have a cost.
          if (task.costUsd == null || task.pendingBill) {
            task.costPending = true;
            exp.costIncomplete = true;
          }
        }
        if (task.status === "queued" || task.status === "coding") task.status = "cancelled";
      }
    }
    this.saveEvalExperiment(exp);
  }

  /** Pending bills of ended experiments for one Runner target; only its host journals can settle them. */
  listUnsettledEvalBills(target: EvalTarget, localRunnerId: string) {
    const rows = this.db.prepare(`SELECT state_json FROM eval_experiments
      WHERE status IN ('cancelled', 'failed') AND state_json LIKE '%"pendingBill"%'`).all() as Array<{ state_json: string }>;
    return rows.flatMap(row => {
      const exp = JSON.parse(row.state_json) as EvalExperimentRecord;
      if ((exp.executionTarget ?? "cloud") !== target || (target === "local" && exp.targetRunnerId !== localRunnerId)) return [];
      return exp.rounds.flatMap(round => round.tasks.flatMap(task => task.costPending && task.pendingBill
        ? [{ experimentId: exp.id, round: round.round, competitorKey: task.competitorKey, ...task.pendingBill }] : []));
    });
  }

  /** Applies a Runner's settlement of one pending bill once; a replay or a stale bill changes nothing. */
  settleEvalBill(experimentId: string, settlement: {
    round: number; competitorKey: string; id: string; usd: number; incomplete: boolean;
    unmeteredRequests?: number; totalRequests?: number;
  }): EvalExperimentRecord | null {
    const exp = this.getEvalExperiment(experimentId);
    const task = exp?.rounds.find(r => r.round === settlement.round)?.tasks
      .find(t => t.competitorKey === settlement.competitorKey);
    const bill = task?.pendingBill;
    if (!exp || !task?.costPending || !bill || bill.id !== settlement.id || !Number.isFinite(settlement.usd) ||
        settlement.usd < 0 || (exp.status !== "cancelled" && exp.status !== "failed")) return null;
    task.costUsd = usd8((task.costUsd ?? 0) + settlement.usd);
    // Live charges the Runner reported before it went silent are already in the subtotal.
    exp.totalCostUsd = usd8(exp.totalCostUsd + Math.max(0, settlement.usd - bill.observedUsd));
    if (settlement.incomplete || bill.priorIncomplete) task.costIncomplete = true;
    else delete task.costIncomplete;
    for (const key of ["unmeteredRequests", "totalRequests"] as const) {
      const count = settlement[key];
      if (Number.isSafeInteger(count) && count! > 0) task[key] = (task[key] ?? 0) + count!;
    }
    const record = task.attemptLog?.find(a => a.attempt === bill.attempt);
    if (record) {
      record.costUsd = settlement.usd;
      if (settlement.incomplete) record.costIncomplete = true;
    }
    delete task.pendingBill;
    delete task.costPending;
    exp.costIncomplete = exp.rounds.some(round => round.tasks.some(t =>
      t.costIncomplete || ((t.costPending || t.startedAt) && t.costUsd == null)));
    this.saveEvalExperiment(exp);
    return exp;
  }

  reconcileEvalCost(existing: EvalExperimentRecord, report: EvalExperimentRecord): void {
    if (!Number.isFinite(report.totalCostUsd) || report.totalCostUsd < existing.totalCostUsd) return;
    // Late billing must never restore an older progress snapshot or change the terminal result.
    for (const round of existing.rounds) {
      const incoming = report.rounds.find(r => r.round === round.round);
      for (const task of round.tasks) {
        const peer = incoming?.tasks.find(t => t.competitorKey === task.competitorKey);
        if (!peer || peer.costUsd == null || peer.costUsd < (task.costUsd ?? 0)) continue;
        delete task.costPending;
        task.costUsd = peer.costUsd;
        if (peer.costIncomplete) task.costIncomplete = true;
        else delete task.costIncomplete;
        task.inputTokens = peer.inputTokens;
        task.outputTokens = peer.outputTokens;
        task.cacheHitRate = peer.cacheHitRate;
        // The Runner's own end of an attempt replaces the estimate made when the experiment ended.
        if (peer.attemptLog && peer.attemptLog.length >= (task.attemptLog?.length ?? 0)) {
          task.attemptLog = peer.attemptLog;
          task.cliVersion = peer.attemptLog.at(-1)?.cliVersion;
          task.profileTools = peer.profileTools;
          task.durationSec = peer.durationSec;
        }
      }
    }
    existing.totalCostUsd = report.totalCostUsd;
    existing.costIncomplete = report.costIncomplete || existing.rounds.some(round =>
      round.tasks.some(task => task.costIncomplete || ((task.costPending || task.startedAt) && task.costUsd == null))
    );
    this.saveEvalExperiment(existing);
  }

  saveEvalExperiment(exp: EvalExperimentRecord): void {
    exp.updatedAt = new Date().toISOString();
    this.db
      .prepare("UPDATE eval_experiments SET status = ?, state_json = ?, updated_at = ? WHERE id = ?")
      .run(exp.status, JSON.stringify(exp), exp.updatedAt, exp.id);
    // Pausing, cancelling, parking or ending an experiment ends every agent's access with it.
    if (exp.status !== "running") this.revokeEvalSeats(exp.id);
  }

  // ---- Eval seats ----

  /** Issues or, for a retried request, rotates the attempt's key so no lost key stays usable. */
  issueEvalSeat(input: Omit<EvalSeat, "id" | "revokedAt" | "createdAt"> & { keyHash: string }): EvalSeat {
    const row = this.db.prepare(`
      INSERT INTO eval_seats (id, experiment_id, env_id, round, competitor_key, attempt, claim_generation, stamp_json,
        key_hash, expires_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (experiment_id, round, competitor_key, attempt) DO UPDATE SET
        claim_generation = excluded.claim_generation, stamp_json = excluded.stamp_json, key_hash = excluded.key_hash,
        expires_at = excluded.expires_at, revoked_at = NULL
      RETURNING *
    `).get(
      `seat-${crypto.randomUUID()}`, input.experimentId, input.envId, input.round, input.competitorKey, input.attempt,
      input.claimGeneration, JSON.stringify(input.stamp), input.keyHash, input.expiresAt, new Date().toISOString()
    ) as Record<string, unknown>;
    return this.mapEvalSeat(row);
  }

  /** A usable key: unrevoked, unexpired, and its experiment still running under the claim that issued it. */
  getActiveEvalSeat(keyHash: string): EvalSeat | null {
    const row = this.db.prepare(`
      SELECT s.* FROM eval_seats s JOIN eval_experiments e ON e.id = s.experiment_id
      WHERE s.key_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ? AND e.status = 'running'
        AND coalesce(json_extract(e.state_json, '$.claimGeneration'), 0) = s.claim_generation
    `).get(keyHash, new Date().toISOString()) as Record<string, unknown> | undefined;
    return row ? this.mapEvalSeat(row) : null;
  }

  private submissionTime(): string {
    this.lastSubmittedMs = Math.max(Date.now(), this.lastSubmittedMs + 1);
    return new Date(this.lastSubmittedMs).toISOString();
  }

  getEvalSeat(id: string): EvalSeat | null {
    const row = this.db.prepare("SELECT * FROM eval_seats WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? this.mapEvalSeat(row) : null;
  }

  /** Any seat with this key, usable or not. */
  getEvalSeatByKey(keyHash: string): EvalSeat | null {
    const row = this.db.prepare("SELECT * FROM eval_seats WHERE key_hash = ?").get(keyHash) as Record<string, unknown> | undefined;
    return row ? this.mapEvalSeat(row) : null;
  }

  revokeEvalSeats(experimentId: string, seatId?: string): void {
    const revoked = this.db.prepare(`UPDATE eval_seats SET revoked_at = ? WHERE experiment_id = ? AND revoked_at IS NULL
      AND (? IS NULL OR id = ?) RETURNING id`)
      .all(new Date().toISOString(), experimentId, seatId ?? null, seatId ?? null) as Array<{ id: string }>;
    if (revoked.length) this.onSeatsRevoked?.(revoked.map(row => String(row.id)));
  }

  private mapEvalSeat(r: Record<string, unknown>): EvalSeat {
    return {
      id: String(r.id),
      experimentId: String(r.experiment_id),
      envId: String(r.env_id),
      round: Number(r.round),
      competitorKey: String(r.competitor_key),
      attempt: Number(r.attempt),
      claimGeneration: Number(r.claim_generation),
      stamp: JSON.parse(String(r.stamp_json)),
      expiresAt: String(r.expires_at),
      revokedAt: r.revoked_at ? String(r.revoked_at) : null,
      createdAt: String(r.created_at)
    };
  }

  private normalizeTournament(t: TournamentSummary): TournamentSummary {
    return {
      ...t,
      envId: normalizeEnvId(t.envId),
      gameVariant: t.gameVariant === "tactical-fog" ? "tactical-fog" : "classic",
      completedMatches: typeof t.completedMatches === "number" ? t.completedMatches : t.totalMatches,
      // Rows from before chunked leasing name the single remote host ("feng-learn").
      computeTarget: !t.computeTarget || t.computeTarget === "local" ? "local" : "remote",
      workerId: t.workerId ?? null,
      errorMessage: t.errorMessage ?? null,
      updatedAt: t.updatedAt || t.createdAt
    };
  }

  close(): void {
    this.db.close();
  }

  private mapPrompt(r: Record<string, unknown>): PromptRecord {
    return {
      envId: normalizeEnvId(String(r.env_id || ENV_ID_PUBLIC)),
      version: String(r.version),
      gameVariant: String(r.game_variant) === "tactical-fog" ? "tactical-fog" : "classic",
      kind: String(r.kind) === "iterate" ? "iterate" : "initial",
      title: String(r.title),
      changelog: String(r.changelog),
      content: String(r.content),
      contentHash: String(r.content_hash),
      isActive: Boolean(r.is_active),
      strategyCount: Number(r.strategy_count ?? 0),
      createdAt: String(r.created_at)
    };
  }

  private mapStrategy(r: Record<string, unknown>): StrategyRecord {
    return {
      id: String(r.id),
      envId: normalizeEnvId(String(r.env_id || ENV_ID_PUBLIC)),
      gameVariant: String(r.game_variant) === "tactical-fog" ? "tactical-fog" : "classic",
      name: String(r.name),
      model: String(r.model || "unknown"),
      author: String(r.author),
      agentHarness: String(r.agent_harness || "web-ui"),
      promptVersion: String(r.prompt_version || "manual"),
      version: String(r.version),
      parentStrategyId: r.parent_strategy_id ? String(r.parent_strategy_id) : null,
      iterationRound: Number(r.iteration_round || 1),
      basedOnTournamentId: r.based_on_tournament_id ? String(r.based_on_tournament_id) : null,
      iterationNotes: String(r.iteration_notes || ""),
      description: String(r.description),
      code: String(r.code),
      codeHash: String(r.code_hash),
      isBuiltin: Boolean(r.is_builtin),
      codeProtected: Boolean(r.code_protected),
      ...(r.source_strategy_id ? { sourceStrategyId: String(r.source_strategy_id), sourceEnvId: String(r.source_env_id) } : {}),
      validation: JSON.parse(String(r.validation_json)) as ValidationReport,
      telemetry: r.telemetry_json ? (JSON.parse(String(r.telemetry_json)) as StrategyTelemetry) : null,
      seatId: r.seat_id ? String(r.seat_id) : null,
      submittedAt: String(r.submitted_at ?? r.created_at),
      createdAt: String(r.created_at)
    };
  }

  private mapMatchSummary(r: Record<string, unknown>): MatchSummary {
    let highlights: MatchSummary["highlights"];
    if (typeof r.highlights_json === "string" && r.highlights_json) {
      try {
        highlights = JSON.parse(r.highlights_json) as MatchSummary["highlights"];
      } catch {
        highlights = undefined;
      }
    }
    return {
      id: String(r.id),
      envId: normalizeEnvId(String(r.env_id || ENV_ID_PUBLIC)),
      gameVariant: String(r.game_variant) === "tactical-fog" ? "tactical-fog" : "classic",
      tournamentId: r.tournament_id ? String(r.tournament_id) : null,
      seed: Number(r.seed),
      mode: String(r.mode),
      participants: JSON.parse(String(r.participants_json)) as MatchParticipant[],
      winnerStrategyId: r.winner_strategy_id ? String(r.winner_strategy_id) : null,
      winnerName: r.winner_name ? String(r.winner_name) : null,
      outcome: String(r.outcome) === "win" ? "win" : "draw",
      totalTicks: Number(r.total_ticks),
      durationMs: Number(r.duration_ms),
      ...(highlights ? { highlights } : {}),
      ...(r.worker_id ? { workerId: String(r.worker_id) } : {}),
      createdAt: String(r.created_at)
    };
  }
}

/** Settings and records only the server sizes or writes, whatever a Runner reports. */
export function serverOwnedEvalFields(exp: EvalExperimentRecord): Partial<EvalExperimentRecord> {
  return {
    seedCount: exp.seedCount,
    feedbackGamesPerStrategy: exp.feedbackGamesPerStrategy,
    finalGamesPerStrategy: exp.finalGamesPerStrategy,
    finalSeedsPerPair: exp.finalSeedsPerPair,
    finalSeedCount: exp.finalSeedCount,
    finalEvaluation: exp.finalEvaluation
  };
}

function formatHarnessTag(cli: string): string {
  switch (cli) {
    case "claude":
      return "Claude";
    case "codex":
      return "Codex";
    case "copilot":
      return "Copilot";
    case "pi":
      return "Pi";
    case "antigravity":
      return "Antigravity";
    case "grok":
      return "Grok";
    default:
      return cli;
  }
}

function formatModelTag(model: string): string {
  const clean = model.replace(/^github-copilot\//, "").replace(/^router-maestro\//, "");
  return clean
    .split(/[-_]/)
    .map((p) => (p ? p[0].toUpperCase() + p.slice(1) : ""))
    .join("")
    .slice(0, 22);
}
