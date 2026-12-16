import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type {
  MatchParticipant,
  MatchReplay,
  MatchSummary,
  PromptKind,
  PromptRecord,
  StrategyRecord,
  TournamentSummary,
  ValidationReport
} from "../shared/types.js";
import { BUILTIN_STRATEGIES } from "../builtins/strategies.js";
import {
  DEFAULT_ITERATE_PROMPT_CHANGELOG,
  DEFAULT_ITERATE_PROMPT_CONTENT,
  DEFAULT_ITERATE_PROMPT_TITLE,
  DEFAULT_ITERATE_PROMPT_VERSION,
  DEFAULT_PROMPT_CHANGELOG,
  DEFAULT_PROMPT_CONTENT,
  DEFAULT_PROMPT_TITLE,
  DEFAULT_PROMPT_VERSION
} from "../builtins/prompts.js";
import { hashCode, validateStrategyCode } from "../sandbox/validator.js";
import { nextUniqueVersion } from "./version.js";

const BUILTIN_VERSION = "20261216-000000";

const STRATEGY_SELECT = `
  id, name, model, author, agent_harness, prompt_version, version,
  parent_strategy_id, iteration_round, based_on_tournament_id, iteration_notes,
  description, code, code_hash, is_builtin, validation_json, created_at
`;

export class ArenaDatabase {
  private db: DatabaseSync;

  constructor(dbPath: string) {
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
      CREATE TABLE IF NOT EXISTS prompts (
        version TEXT PRIMARY KEY,
        kind TEXT NOT NULL DEFAULT 'initial',
        title TEXT NOT NULL,
        changelog TEXT NOT NULL,
        content TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        is_active INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_prompts_created ON prompts(created_at DESC);

      CREATE TABLE IF NOT EXISTS strategies (
        id TEXT PRIMARY KEY,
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
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_strategies_name ON strategies(name, version DESC);

      CREATE TABLE IF NOT EXISTS matches (
        id TEXT PRIMARY KEY,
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

    // Safe forward migration for prompts table
    const pCols = this.db.prepare("PRAGMA table_info(prompts)").all() as Array<{ name: string }>;
    const pColNames = new Set(pCols.map((c) => c.name));
    if (!pColNames.has("kind")) {
      this.db.exec("ALTER TABLE prompts ADD COLUMN kind TEXT NOT NULL DEFAULT 'initial';");
    }

    // Safe forward migration for strategies table
    const cols = this.db.prepare("PRAGMA table_info(strategies)").all() as Array<{ name: string }>;
    const colNames = new Set(cols.map((c) => c.name));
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

    this.db.exec(`
      UPDATE strategies
      SET model = 'builtin',
          prompt_version = 'builtin',
          agent_harness = 'builtin',
          version = CASE WHEN CAST(version AS TEXT) = '1' THEN '${BUILTIN_VERSION}' ELSE CAST(version AS TEXT) END
      WHERE is_builtin = 1 AND (model = 'unknown' OR CAST(version AS TEXT) = '1');
    `);
  }

  seedPrompts(): void {
    const initialCount = (
      this.db.prepare("SELECT COUNT(*) AS cnt FROM prompts WHERE kind = 'initial'").get() as { cnt: number }
    ).cnt;
    if (initialCount === 0) {
      this.db
        .prepare(
          `INSERT INTO prompts (version, kind, title, changelog, content, content_hash, is_active, created_at)
           VALUES (?, 'initial', ?, ?, ?, ?, 1, ?)`
        )
        .run(
          DEFAULT_PROMPT_VERSION,
          DEFAULT_PROMPT_TITLE,
          DEFAULT_PROMPT_CHANGELOG,
          DEFAULT_PROMPT_CONTENT,
          hashCode(DEFAULT_PROMPT_CONTENT),
          new Date().toISOString()
        );
    }

    const iterateCount = (
      this.db.prepare("SELECT COUNT(*) AS cnt FROM prompts WHERE kind = 'iterate'").get() as { cnt: number }
    ).cnt;
    if (iterateCount === 0) {
      const existingVersions = new Set(
        (this.db.prepare("SELECT version FROM prompts").all() as Array<{ version: string }>).map((r) => r.version)
      );
      const ver = existingVersions.has(DEFAULT_ITERATE_PROMPT_VERSION)
        ? nextUniqueVersion(existingVersions)
        : DEFAULT_ITERATE_PROMPT_VERSION;
      this.db
        .prepare(
          `INSERT INTO prompts (version, kind, title, changelog, content, content_hash, is_active, created_at)
           VALUES (?, 'iterate', ?, ?, ?, ?, 1, ?)`
        )
        .run(
          ver,
          DEFAULT_ITERATE_PROMPT_TITLE,
          DEFAULT_ITERATE_PROMPT_CHANGELOG,
          DEFAULT_ITERATE_PROMPT_CONTENT,
          hashCode(DEFAULT_ITERATE_PROMPT_CONTENT),
          new Date().toISOString()
        );
    }
  }

  async seedBuiltins(): Promise<void> {
    this.seedPrompts();
    const existing = this.db.prepare("SELECT id FROM strategies WHERE is_builtin = 1").all() as Array<{ id: string }>;
    const existingIds = new Set(existing.map((r) => r.id));

    for (const spec of BUILTIN_STRATEGIES) {
      if (existingIds.has(spec.id)) continue;
      const report = await validateStrategyCode(spec.code);
      this.db
        .prepare(
          `INSERT INTO strategies (id, name, model, author, agent_harness, prompt_version, version, parent_strategy_id, iteration_round, based_on_tournament_id, iteration_notes, description, code, code_hash, is_builtin, validation_json, created_at)
           VALUES (?, ?, 'builtin', ?, 'builtin', 'builtin', ?, NULL, 1, NULL, '', ?, ?, ?, 1, ?, ?)`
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

  // ---- Prompts ----

  listPrompts(kind?: PromptKind): PromptRecord[] {
    const where = kind ? "WHERE p.kind = ?" : "";
    const params = kind ? [kind] : [];
    const rows = this.db
      .prepare(
        `SELECT p.version, p.kind, p.title, p.changelog, p.content, p.content_hash, p.is_active, p.created_at,
                (SELECT COUNT(*) FROM strategies s WHERE s.prompt_version = p.version) AS strategy_count
         FROM prompts p
         ${where}
         ORDER BY p.version DESC`
      )
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapPrompt(r));
  }

  getActivePrompt(kind: PromptKind = "initial"): PromptRecord {
    const row = this.db
      .prepare(
        `SELECT p.version, p.kind, p.title, p.changelog, p.content, p.content_hash, p.is_active, p.created_at,
                (SELECT COUNT(*) FROM strategies s WHERE s.prompt_version = p.version) AS strategy_count
         FROM prompts p
         WHERE p.kind = ? AND p.is_active = 1
         ORDER BY p.version DESC
         LIMIT 1`
      )
      .get(kind) as Record<string, unknown> | undefined;
    if (row) return this.mapPrompt(row);
    const list = this.listPrompts(kind);
    if (list.length > 0) return list[0];
    this.seedPrompts();
    return this.listPrompts(kind)[0];
  }

  getPrompt(version: string): PromptRecord | null {
    const row = this.db
      .prepare(
        `SELECT p.version, p.kind, p.title, p.changelog, p.content, p.content_hash, p.is_active, p.created_at,
                (SELECT COUNT(*) FROM strategies s WHERE s.prompt_version = p.version) AS strategy_count
         FROM prompts p
         WHERE p.version = ?`
      )
      .get(version) as Record<string, unknown> | undefined;
    return row ? this.mapPrompt(row) : null;
  }

  createPrompt(input: {
    kind?: PromptKind;
    title: string;
    changelog: string;
    content: string;
    activate?: boolean;
  }): PromptRecord {
    const kind: PromptKind = input.kind === "iterate" ? "iterate" : "initial";
    const existingRows = this.db.prepare("SELECT version FROM prompts").all() as Array<{ version: string }>;
    const version = nextUniqueVersion(new Set(existingRows.map((r) => r.version)));
    const contentHash = hashCode(input.content);
    const createdAt = new Date().toISOString();
    const activate = input.activate !== false;

    if (activate) {
      this.db.prepare("UPDATE prompts SET is_active = 0 WHERE kind = ?").run(kind);
    }

    this.db
      .prepare(
        `INSERT INTO prompts (version, kind, title, changelog, content, content_hash, is_active, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        version,
        kind,
        input.title.trim(),
        input.changelog.trim(),
        input.content,
        contentHash,
        activate ? 1 : 0,
        createdAt
      );

    return {
      version,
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

  activatePrompt(version: string): PromptRecord | null {
    const found = this.getPrompt(version);
    if (!found) return null;
    this.db.prepare("UPDATE prompts SET is_active = 0 WHERE kind = ?").run(found.kind);
    this.db.prepare("UPDATE prompts SET is_active = 1 WHERE version = ?").run(version);
    return this.getPrompt(version);
  }

  // ---- Strategies ----

  listStrategies(filters?: { promptVersion?: string; model?: string }): StrategyRecord[] {
    const where: string[] = [];
    const params: string[] = [];
    if (filters?.promptVersion) {
      where.push("prompt_version = ?");
      params.push(filters.promptVersion);
    }
    if (filters?.model) {
      where.push("lower(model) = lower(?)");
      params.push(filters.model);
    }
    const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT ${STRATEGY_SELECT}
         FROM strategies
         ${clause}
         ORDER BY is_builtin DESC, created_at DESC`
      )
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapStrategy(r));
  }

  getStrategy(id: string): StrategyRecord | null {
    const row = this.db
      .prepare(`SELECT ${STRATEGY_SELECT} FROM strategies WHERE id = ?`)
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapStrategy(row) : null;
  }

  createStrategy(input: {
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
  }): { record: StrategyRecord; duplicate: boolean } {
    const cleanName = input.name.trim();
    const existingSame = this.db
      .prepare(
        `SELECT ${STRATEGY_SELECT}
         FROM strategies WHERE lower(name) = lower(?) AND code_hash = ? LIMIT 1`
      )
      .get(cleanName, input.validation.codeHash) as Record<string, unknown> | undefined;

    if (existingSame) {
      return { record: this.mapStrategy(existingSame), duplicate: true };
    }

    const parent = input.parentStrategyId ? this.getStrategy(input.parentStrategyId) : null;
    const iterationRound = parent ? parent.iterationRound + 1 : 1;

    const existingVersions = this.db
      .prepare("SELECT version FROM strategies WHERE lower(name) = lower(?)")
      .all(cleanName) as Array<{ version: string }>;
    const version = nextUniqueVersion(new Set(existingVersions.map((r) => String(r.version))));

    const id = `strat-${crypto.randomUUID().slice(0, 8)}`;
    const createdAt = new Date().toISOString();
    const cleanModel = input.model.trim();
    const cleanAuthor = input.author.trim() || "Anonymous";
    const cleanHarness = input.agentHarness.trim() || "api";
    const cleanPromptVersion = input.promptVersion.trim();
    const cleanDesc = input.description.trim();
    const cleanParentId = parent ? parent.id : null;
    const cleanTourId = input.basedOnTournamentId?.trim() || null;
    const cleanIterNotes = (input.iterationNotes || "").trim();

    this.db
      .prepare(
        `INSERT INTO strategies (id, name, model, author, agent_harness, prompt_version, version, parent_strategy_id, iteration_round, based_on_tournament_id, iteration_notes, description, code, code_hash, is_builtin, validation_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
      )
      .run(
        id,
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
        createdAt
      );

    return {
      record: {
        id,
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
        validation: input.validation,
        createdAt
      },
      duplicate: false
    };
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
    }
  ): { record: StrategyRecord | null; error?: string } {
    const existing = this.getStrategy(id);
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

  deleteStrategy(id: string): { deleted: boolean; reason?: string } {
    const rec = this.getStrategy(id);
    if (!rec) return { deleted: false, reason: "Strategy not found." };
    if (rec.isBuiltin) return { deleted: false, reason: "Built-in benchmark strategies cannot be deleted." };
    this.db.prepare("DELETE FROM strategies WHERE id = ?").run(id);
    return { deleted: true };
  }

  // ---- Matches & Tournaments ----

  saveMatch(input: {
    tournamentId?: string | null;
    mode: string;
    replay: MatchReplay;
    durationMs: number;
  }): MatchSummary {
    const id = `match-${crypto.randomUUID().slice(0, 8)}`;
    const createdAt = new Date().toISOString();
    const winnerParticipant =
      input.replay.winnerSeat !== null ? input.replay.participants[input.replay.winnerSeat] : null;
    const winnerLabel = winnerParticipant ? `${winnerParticipant.name} (${winnerParticipant.version})` : null;

    this.db
      .prepare(
        `INSERT INTO matches (id, tournament_id, seed, mode, participants_json, winner_strategy_id, winner_name, outcome, total_ticks, duration_ms, replay_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.tournamentId ?? null,
        input.replay.seed,
        input.mode,
        JSON.stringify(input.replay.participants),
        input.replay.winnerStrategyId,
        winnerLabel,
        input.replay.outcome,
        input.replay.totalTicks,
        input.durationMs,
        JSON.stringify(input.replay),
        createdAt
      );

    return {
      id,
      tournamentId: input.tournamentId ?? null,
      seed: input.replay.seed,
      mode: input.mode,
      participants: input.replay.participants,
      winnerStrategyId: input.replay.winnerStrategyId,
      winnerName: winnerLabel,
      outcome: input.replay.outcome,
      totalTicks: input.replay.totalTicks,
      durationMs: input.durationMs,
      createdAt
    };
  }

  listMatches(limit = 50): MatchSummary[] {
    const rows = this.db
      .prepare(
        `SELECT id, tournament_id, seed, mode, participants_json, winner_strategy_id, winner_name, outcome, total_ticks, duration_ms, created_at
         FROM matches ORDER BY created_at DESC LIMIT ?`
      )
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapMatchSummary(r));
  }

  listMatchesByTournament(tournamentId: string): MatchSummary[] {
    const rows = this.db
      .prepare(
        `SELECT id, tournament_id, seed, mode, participants_json, winner_strategy_id, winner_name, outcome, total_ticks, duration_ms, created_at
         FROM matches WHERE tournament_id = ? ORDER BY created_at ASC`
      )
      .all(tournamentId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapMatchSummary(r));
  }

  listMatchesForStrategy(
    strategyId: string,
    tournamentId?: string,
    limit = 200
  ): Array<{ summary: MatchSummary; replay: MatchReplay }> {
    const likePattern = `%"strategyId":"${strategyId}"%`;
    const rows = tournamentId
      ? (this.db
          .prepare(
            `SELECT id, tournament_id, seed, mode, participants_json, winner_strategy_id, winner_name, outcome, total_ticks, duration_ms, replay_json, created_at
             FROM matches
             WHERE tournament_id = ? AND participants_json LIKE ?
             ORDER BY created_at DESC LIMIT ?`
          )
          .all(tournamentId, likePattern, limit) as Array<Record<string, unknown>>)
      : (this.db
          .prepare(
            `SELECT id, tournament_id, seed, mode, participants_json, winner_strategy_id, winner_name, outcome, total_ticks, duration_ms, replay_json, created_at
             FROM matches
             WHERE participants_json LIKE ?
             ORDER BY created_at DESC LIMIT ?`
          )
          .all(likePattern, limit) as Array<Record<string, unknown>>);

    return rows.map((row) => ({
      summary: this.mapMatchSummary(row),
      replay: JSON.parse(String(row.replay_json)) as MatchReplay
    }));
  }

  listAllMatchesForRatings(): MatchSummary[] {
    const rows = this.db
      .prepare(
        `SELECT id, tournament_id, seed, mode, participants_json, winner_strategy_id, winner_name, outcome, total_ticks, duration_ms, created_at
         FROM matches ORDER BY created_at DESC LIMIT ?`
      )
      .all(limitSafe(2000)) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapMatchSummary(r));
  }

  getMatch(id: string): { summary: MatchSummary; replay: MatchReplay } | null {
    const row = this.db
      .prepare(
        `SELECT id, tournament_id, seed, mode, participants_json, winner_strategy_id, winner_name, outcome, total_ticks, duration_ms, replay_json, created_at
         FROM matches WHERE id = ?`
      )
      .get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      summary: this.mapMatchSummary(row),
      replay: JSON.parse(String(row.replay_json)) as MatchReplay
    };
  }

  saveTournament(summary: TournamentSummary): void {
    this.db
      .prepare(
        `INSERT INTO tournaments (id, name, mode, strategy_ids_json, seeds_json, swap_seats, status, summary_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        summary.id,
        summary.name,
        summary.mode,
        JSON.stringify(summary.strategyIds),
        JSON.stringify(summary.seeds),
        summary.swapSeats ? 1 : 0,
        summary.status,
        JSON.stringify(summary),
        summary.createdAt
      );
  }

  updateTournament(summary: TournamentSummary): void {
    this.db
      .prepare("UPDATE tournaments SET status = ?, summary_json = ? WHERE id = ?")
      .run(summary.status, JSON.stringify(summary), summary.id);
  }

  listTournaments(limit = 25): TournamentSummary[] {
    const rows = this.db
      .prepare("SELECT summary_json FROM tournaments ORDER BY created_at DESC LIMIT ?")
      .all(limit) as Array<{ summary_json: string }>;
    return rows.map((r) => this.normalizeTournament(JSON.parse(r.summary_json) as TournamentSummary));
  }

  getTournament(id: string): TournamentSummary | null {
    const row = this.db
      .prepare("SELECT summary_json FROM tournaments WHERE id = ?")
      .get(id) as { summary_json: string } | undefined;
    return row ? this.normalizeTournament(JSON.parse(row.summary_json) as TournamentSummary) : null;
  }

  private normalizeTournament(t: TournamentSummary): TournamentSummary {
    return {
      ...t,
      completedMatches: typeof t.completedMatches === "number" ? t.completedMatches : t.totalMatches,
      computeTarget: t.computeTarget || "local",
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
      version: String(r.version),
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
      validation: JSON.parse(String(r.validation_json)) as ValidationReport,
      createdAt: String(r.created_at)
    };
  }

  private mapMatchSummary(r: Record<string, unknown>): MatchSummary {
    return {
      id: String(r.id),
      tournamentId: r.tournament_id ? String(r.tournament_id) : null,
      seed: Number(r.seed),
      mode: String(r.mode),
      participants: JSON.parse(String(r.participants_json)) as MatchParticipant[],
      winnerStrategyId: r.winner_strategy_id ? String(r.winner_strategy_id) : null,
      winnerName: r.winner_name ? String(r.winner_name) : null,
      outcome: String(r.outcome) === "win" ? "win" : "draw",
      totalTicks: Number(r.total_ticks),
      durationMs: Number(r.duration_ms),
      createdAt: String(r.created_at)
    };
  }
}

function limitSafe(n: number): number {
  return Math.max(1, Math.min(5000, Math.floor(n)));
}
