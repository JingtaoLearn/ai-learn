import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type {
  MatchParticipant,
  MatchReplay,
  MatchSummary,
  StrategyRecord,
  TournamentSummary,
  ValidationReport
} from "../shared/types.js";
import { BUILTIN_STRATEGIES } from "../builtins/strategies.js";
import { validateStrategyCode } from "../sandbox/validator.js";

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
      CREATE TABLE IF NOT EXISTS strategies (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        author TEXT NOT NULL,
        version INTEGER NOT NULL,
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
  }

  async seedBuiltins(): Promise<void> {
    const existing = this.db.prepare("SELECT id FROM strategies WHERE is_builtin = 1").all() as Array<{ id: string }>;
    const existingIds = new Set(existing.map((r) => r.id));

    for (const spec of BUILTIN_STRATEGIES) {
      if (existingIds.has(spec.id)) continue;
      const report = await validateStrategyCode(spec.code);
      this.db
        .prepare(
          `INSERT INTO strategies (id, name, author, version, description, code, code_hash, is_builtin, validation_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
        )
        .run(
          spec.id,
          spec.name,
          spec.author,
          1,
          spec.description,
          spec.code,
          report.codeHash,
          JSON.stringify(report),
          new Date().toISOString()
        );
    }
  }

  listStrategies(): StrategyRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, name, author, version, description, code, code_hash, is_builtin, validation_json, created_at
         FROM strategies
         ORDER BY is_builtin DESC, created_at DESC`
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapStrategy(r));
  }

  getStrategy(id: string): StrategyRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, name, author, version, description, code, code_hash, is_builtin, validation_json, created_at
         FROM strategies WHERE id = ?`
      )
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapStrategy(row) : null;
  }

  createStrategy(input: {
    name: string;
    author: string;
    description: string;
    code: string;
    validation: ValidationReport;
  }): { record: StrategyRecord; duplicate: boolean } {
    const cleanName = input.name.trim();
    const existingSame = this.db
      .prepare(
        `SELECT id, name, author, version, description, code, code_hash, is_builtin, validation_json, created_at
         FROM strategies WHERE lower(name) = lower(?) AND code_hash = ? LIMIT 1`
      )
      .get(cleanName, input.validation.codeHash) as Record<string, unknown> | undefined;

    if (existingSame) {
      return { record: this.mapStrategy(existingSame), duplicate: true };
    }

    const maxVerRow = this.db
      .prepare("SELECT MAX(version) AS maxVer FROM strategies WHERE lower(name) = lower(?)")
      .get(cleanName) as { maxVer: number | null } | undefined;

    const version = (maxVerRow?.maxVer ?? 0) + 1;
    const id = `strat-${crypto.randomUUID().slice(0, 8)}`;
    const createdAt = new Date().toISOString();

    this.db
      .prepare(
        `INSERT INTO strategies (id, name, author, version, description, code, code_hash, is_builtin, validation_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
      )
      .run(
        id,
        cleanName,
        input.author.trim() || "Anonymous",
        version,
        input.description.trim(),
        input.code,
        input.validation.codeHash,
        JSON.stringify(input.validation),
        createdAt
      );

    return {
      record: {
        id,
        name: cleanName,
        author: input.author.trim() || "Anonymous",
        version,
        description: input.description.trim(),
        code: input.code,
        codeHash: input.validation.codeHash,
        isBuiltin: false,
        validation: input.validation,
        createdAt
      },
      duplicate: false
    };
  }

  deleteStrategy(id: string): { deleted: boolean; reason?: string } {
    const rec = this.getStrategy(id);
    if (!rec) return { deleted: false, reason: "Strategy not found." };
    if (rec.isBuiltin) return { deleted: false, reason: "Built-in benchmark strategies cannot be deleted." };
    this.db.prepare("DELETE FROM strategies WHERE id = ?").run(id);
    return { deleted: true };
  }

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
        winnerParticipant ? `${winnerParticipant.name} v${winnerParticipant.version}` : null,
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
      winnerName: winnerParticipant ? `${winnerParticipant.name} v${winnerParticipant.version}` : null,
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

  listAllMatchesForRatings(): MatchSummary[] {
    const rows = this.db
      .prepare(
        `SELECT id, tournament_id, seed, mode, participants_json, winner_strategy_id, winner_name, outcome, total_ticks, duration_ms, created_at
         FROM matches ORDER BY created_at DESC LIMIT 2000`
      )
      .all() as Array<Record<string, unknown>>;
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

  listTournaments(limit = 25): TournamentSummary[] {
    const rows = this.db
      .prepare("SELECT summary_json FROM tournaments ORDER BY created_at DESC LIMIT ?")
      .all(limit) as Array<{ summary_json: string }>;
    return rows.map((r) => JSON.parse(r.summary_json) as TournamentSummary);
  }

  getTournament(id: string): TournamentSummary | null {
    const row = this.db
      .prepare("SELECT summary_json FROM tournaments WHERE id = ?")
      .get(id) as { summary_json: string } | undefined;
    return row ? (JSON.parse(row.summary_json) as TournamentSummary) : null;
  }

  close(): void {
    this.db.close();
  }

  private mapStrategy(r: Record<string, unknown>): StrategyRecord {
    return {
      id: String(r.id),
      name: String(r.name),
      author: String(r.author),
      version: Number(r.version),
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
      outcome: (String(r.outcome) === "win" ? "win" : "draw"),
      totalTicks: Number(r.total_ticks),
      durationMs: Number(r.duration_ms),
      createdAt: String(r.created_at)
    };
  }
}
