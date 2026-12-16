export interface WallSegment {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface ArenaRules {
  dt: number;
  maxTicks: number;
  tankRadius: number;
  tankSpeed: number;
  reverseScale: number;
  turnSpeed: number;
  shellRadius: number;
  shellSpeed: number;
  maxBounces: number;
  shellTtl: number;
  fireCooldown: number;
  maxActiveShells: number;
  selfDamageGrace: number;
  wallThickness: number;
}

export interface ArenaLayout {
  seed: number;
  width: number;
  height: number;
  cols: number;
  rows: number;
  cellSize: number;
  walls: WallSegment[];
}

export interface TankSnapshot {
  id: number;
  strategyId: string;
  name: string;
  color: string;
  x: number;
  y: number;
  angle: number;
  radius: number;
  alive: boolean;
  cooldown: number;
  activeShells: number;
  maxShells: number;
  kills: number;
  faults: number;
}

export interface ShellSnapshot {
  id: number;
  ownerId: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
  bouncesLeft: number;
  bouncesUsed: number;
  ttl: number;
  age: number;
}

/**
 * Unified read-only state snapshot passed to every strategy's `decide(state, memory)`.
 */
export interface StrategyState {
  tick: number;
  dt: number;
  time: number;
  me: {
    id: number;
    name: string;
    x: number;
    y: number;
    angle: number;
    radius: number;
    alive: boolean;
    cooldown: number;
    activeShells: number;
    maxShells: number;
  };
  enemies: Array<{
    id: number;
    name: string;
    x: number;
    y: number;
    angle: number;
    radius: number;
    alive: boolean;
    cooldown: number;
  }>;
  shells: Array<{
    id: number;
    ownerId: number;
    x: number;
    y: number;
    vx: number;
    vy: number;
    bouncesLeft: number;
    ttl: number;
  }>;
  arena: {
    width: number;
    height: number;
    cols: number;
    rows: number;
    cellSize: number;
    walls: WallSegment[];
  };
  rules: {
    tankSpeed: number;
    reverseScale: number;
    turnSpeed: number;
    shellSpeed: number;
    maxBounces: number;
    shellTtl: number;
    fireCooldown: number;
    selfDamageGrace: number;
  };
}

/**
 * Unified action returned by `decide(state, memory)` each tick.
 */
export interface StrategyAction {
  drive: number;
  turn: number;
  fire: boolean;
}

export type MatchEvent =
  | { type: "fire"; tick: number; tankId: number; shellId: number; x: number; y: number }
  | { type: "bounce"; tick: number; shellId: number; ownerId: number; x: number; y: number; bouncesLeft: number }
  | { type: "kill"; tick: number; killerId: number; victimId: number; x: number; y: number; selfKill: boolean; ricochet: boolean }
  | { type: "fault"; tick: number; tankId: number; reason: string; disqualified: boolean };

export interface ReplayFrame {
  tick: number;
  tanks: Array<{
    id: number;
    x: number;
    y: number;
    angle: number;
    alive: boolean;
    cooldown: number;
  }>;
  shells: Array<{
    id: number;
    ownerId: number;
    x: number;
    y: number;
    vx: number;
    vy: number;
    bouncesLeft: number;
  }>;
  events: MatchEvent[];
}

export interface MatchParticipant {
  seat: number;
  strategyId: string;
  name: string;
  version: string;
  model: string;
  promptVersion: string;
  color: string;
  alive: boolean;
  kills: number;
  faults: number;
  avgTickMs: number;
  maxTickMs: number;
  disqualifiedReason?: string;
}

export interface MatchReplay {
  seed: number;
  arena: ArenaLayout;
  rules: ArenaRules;
  participants: MatchParticipant[];
  frames: ReplayFrame[];
  winnerSeat: number | null;
  winnerStrategyId: string | null;
  outcome: "win" | "draw";
  totalTicks: number;
}

export interface ValidationStage {
  stage: "static_security" | "interface_contract" | "smoke_simulation" | "latency_budget";
  label: string;
  passed: boolean;
  message: string;
  details?: string[];
}

export interface ValidationReport {
  valid: boolean;
  codeHash: string;
  byteLength: number;
  stages: ValidationStage[];
  metrics: {
    ticksSimulated: number;
    avgTickMs: number;
    maxTickMs: number;
    fireCount: number;
    moveCount: number;
    sampleActions: StrategyAction[];
  };
}

export type PromptKind = "initial" | "iterate";

export interface PromptRecord {
  version: string;
  kind: PromptKind;
  title: string;
  changelog: string;
  content: string;
  contentHash: string;
  isActive: boolean;
  strategyCount: number;
  createdAt: string;
}

export interface StrategyRecord {
  id: string;
  name: string;
  model: string;
  author: string;
  agentHarness: string;
  promptVersion: string;
  version: string;
  parentStrategyId: string | null;
  iterationRound: number;
  basedOnTournamentId: string | null;
  iterationNotes: string;
  description: string;
  code: string;
  codeHash: string;
  isBuiltin: boolean;
  validation: ValidationReport;
  createdAt: string;
}

export interface StrategyAnalysisMatchSample {
  matchId: string;
  tournamentId: string | null;
  seed: number;
  opponents: Array<{ strategyId: string; name: string; model: string }>;
  outcome: "win" | "loss" | "draw";
  ticks: number;
  cause: string;
  selfKilled: boolean;
  killedByRicochet: boolean;
  ricochetKills: number;
  shotsFired: number;
  bouncesTriggered: number;
  avgTickMs: number;
  replayApiUrl: string;
  replayWebUrl: string;
}

export interface StrategyAnalysisReport {
  strategy: {
    id: string;
    name: string;
    version: string;
    model: string;
    promptVersion: string;
    iterationRound: number;
    parentStrategyId: string | null;
    basedOnTournamentId: string | null;
    iterationNotes: string;
    description: string;
  };
  code: string;
  scope: {
    tournamentId: string | null;
    matchesAnalyzed: number;
  };
  summary: {
    wins: number;
    draws: number;
    losses: number;
    winRate: number;
    kills: number;
    ricochetKills: number;
    selfKills: number;
    deathsByDirect: number;
    deathsByRicochet: number;
    faults: number;
    avgSurvivalTicks: number;
    avgTickMs: number;
    maxTickMs: number;
  };
  byOpponent: Array<{
    opponentId: string;
    opponentName: string;
    opponentModel: string;
    wins: number;
    draws: number;
    losses: number;
    games: number;
    winRate: number;
  }>;
  lineage: Array<{
    id: string;
    name: string;
    version: string;
    iterationRound: number;
    promptVersion: string;
    iterationNotes: string;
    createdAt: string;
  }>;
  tournaments: Array<{
    id: string;
    name: string;
    rank: number;
    totalCompetitors: number;
    rating: number;
    wins: number;
    draws: number;
    losses: number;
    createdAt: string;
  }>;
  sampleLossesAndDraws: StrategyAnalysisMatchSample[];
  recommendedSparringOpponents: string[];
}

export interface SparringMatchDiagnostic {
  opponentId: string;
  opponentName: string;
  seed: number;
  candidateSeat: number;
  outcome: "win" | "loss" | "draw";
  ticks: number;
  kills: number;
  selfKilled: boolean;
  ricochetKills: number;
  bouncesTriggered: number;
  shotsFired: number;
  faults: number;
  avgTickMs: number;
  maxTickMs: number;
  summary: string;
}

export interface SparringReport {
  validation: ValidationReport;
  totalGames: number;
  wins: number;
  draws: number;
  losses: number;
  winRate: number;
  selfKills: number;
  ricochetKills: number;
  avgTickMs: number;
  maxTickMs: number;
  byOpponent: Array<{
    opponentId: string;
    opponentName: string;
    wins: number;
    draws: number;
    losses: number;
    games: number;
    winRate: number;
  }>;
  matches: SparringMatchDiagnostic[];
}

export interface MatchSummary {
  id: string;
  tournamentId: string | null;
  seed: number;
  mode: string;
  participants: MatchParticipant[];
  winnerStrategyId: string | null;
  winnerName: string | null;
  outcome: "win" | "draw";
  totalTicks: number;
  durationMs: number;
  createdAt: string;
}

export interface RatingEntry {
  strategyId: string;
  name: string;
  version: string;
  model: string;
  promptVersion: string;
  iterationRound: number;
  parentStrategyId: string | null;
  ratingDelta: number | null;
  isBuiltin: boolean;
  rating: number;
  wins: number;
  draws: number;
  losses: number;
  games: number;
  winRate: number;
  kills: number;
  faults: number;
}

export interface HeadToHeadCell {
  wins: number;
  draws: number;
  losses: number;
  games: number;
}

export interface TournamentPlanItem {
  index: number;
  seed: number;
  mode: string;
  strategyIds: string[];
}

export interface ComputeWorkerInfo {
  workerId: string;
  hostname: string;
  cores: number;
  memoryMb: number;
  freeMemMb?: number;
  loadAvg1m?: number;
  busy: boolean;
  activeJobId: string | null;
  lastSeenAt: string;
  online: boolean;
}

export interface ComputeStatusResponse {
  heavyThreshold: number;
  heavyCpuSecThreshold?: number;
  remoteOnline: boolean;
  local?: {
    cores: number;
    loadAvg1m: number;
    freeMemMb: number;
  };
  workers: ComputeWorkerInfo[];
}

export interface TournamentSummary {
  id: string;
  name: string;
  mode: "1v1" | "ffa";
  strategyIds: string[];
  seeds: number[];
  swapSeats: boolean;
  status: "queued" | "running" | "completed" | "failed";
  totalMatches: number;
  completedMatches: number;
  computeTarget: "local" | "feng-learn";
  workerId?: string | null;
  estTotalCpuSec?: number;
  effectiveConcurrency?: number;
  routingReason?: string;
  errorMessage?: string | null;
  standings: RatingEntry[];
  matrix: Record<string, Record<string, HeadToHeadCell>>;
  matchIds: string[];
  createdAt: string;
  updatedAt?: string;
}
