export type GameVariant = "classic" | "tactical-fog";

export interface WallSegment {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface ArenaRules {
  dt: number;
  maxTicks: number;
  shrinkStartTick?: number;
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
  /** The generator seed of a map the server played. */
  seed?: number;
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
    dt: number;
    maxTicks: number;
    shrinkStartTick?: number;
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
  };
  safeZone?: { minX: number; minY: number; maxX: number; maxY: number };
  telemetry?: {
    lastCpuMs: number;
    lastThinkTicks: number;
    totalStalledTicks: number;
    unitCpuMs: number;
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
  | { type: "kill"; tick: number; killerId: number; victimId: number; x: number; y: number; selfKill: boolean; ricochet: boolean; cause?: "zone" }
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
  safeZone?: { minX: number; minY: number; maxX: number; maxY: number };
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
  stalledTicks?: number;
  disqualifiedReason?: string;
}

export interface TacticalBush {
  id: number;
  x: number;
  y: number;
  radius: number;
}

export interface TacticalDepot {
  id: number;
  team: number | null;
  x: number;
  y: number;
  radius: number;
}

export interface TacticalSmoke {
  id: number;
  x: number;
  y: number;
  radius: number;
  ttl: number;
}

export interface TacticalSafeZone {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface TacticalSoundPing {
  x: number;
  y: number;
  tick: number;
  kind: "fire" | "ram";
}

export interface TacticalRules {
  dt: number;
  maxTicks: number;
  shrinkStartTick: number;
  squadSize: number;
  tankRadius: number;
  tankSpeed: number;
  reverseScale: number;
  turnSpeed: number;
  turretSpeed: number;
  maxHp: number;
  maxAmmo: number;
  maxActiveShells: number;
  fireCooldown: number;
  reloadSecondsPerShell: number;
  shellRadius: number;
  shellSpeed: number;
  maxBounces: number;
  shellTtl: number;
  selfDamageGrace: number;
  wallThickness: number;
  visionRadius: number;
  bushSpotFactor: number;
  muzzleRevealRadius: number;
  muzzleRevealSeconds: number;
  wreckSmokeDuration: number;
  wreckSmokeRadius: number;
  soundPingDuration: number;
  ramMinClosingSpeed: number;
  ramCooldownSeconds: number;
}

export interface TacticalArenaLayout {
  /** The generator seed of a map the server played. */
  seed?: number;
  width: number;
  height: number;
  cols: number;
  rows: number;
  cellSize: number;
  walls: WallSegment[];
  bushes: TacticalBush[];
  depots: TacticalDepot[];
}

export interface TacticalTankAction {
  drive: number;
  turn: number;
  turretTurn: number;
  fire: boolean;
}

export type TacticalSquadAction = Record<string, TacticalTankAction>;

export interface TacticalStrategyState {
  tick: number;
  dt: number;
  time: number;
  team: number;
  allies: Array<{
    id: number;
    x: number;
    y: number;
    hullAngle: number;
    turretAngle: number;
    radius: number;
    hp: number;
    maxHp: number;
    alive: boolean;
    ammo: number;
    maxAmmo: number;
    activeShells: number;
    maxShells: number;
    cooldown: number;
    reloadingProgress: number;
    inBush: boolean;
    concealmentBroken: boolean;
  }>;
  visibleEnemies: Array<{
    id: number;
    x: number;
    y: number;
    hullAngle: number;
    turretAngle: number;
    radius: number;
    hp: number;
    maxHp: number;
    inBush: boolean;
  }>;
  /** Your squad's shells and the enemy shells it sees. */
  visibleShells: Array<{
    /** Your team's own number for the shell, counting shells in the order your state first shows them. */
    id: number;
    /** The firing ally's id, or -1 for an enemy shell. */
    ownerId: number;
    ownerTeam: number;
    x: number;
    y: number;
    vx: number;
    vy: number;
    bouncesLeft: number;
    ttl: number;
  }>;
  /** `id` counts clouds in the order your state first shows them, like `visibleShells`. */
  visibleSmokes: TacticalSmoke[];
  soundPings: TacticalSoundPing[];
  map: {
    width: number;
    height: number;
    cols: number;
    rows: number;
    cellSize: number;
    safeZone: TacticalSafeZone;
    exploredCells: number[];
    discoveredWalls: WallSegment[];
    discoveredBushes: TacticalBush[];
    discoveredDepots: TacticalDepot[];
  };
  rules: TacticalRules;
}

export type TacticalEvent =
  | { type: "fire"; tick: number; tankId: number; team: number; shellId: number; x: number; y: number }
  | { type: "bounce"; tick: number; shellId: number; ownerId: number; x: number; y: number; bouncesLeft: number }
  | {
      type: "hit";
      tick: number;
      shooterId: number;
      victimId: number;
      damage: number;
      arc: "front" | "side" | "rear";
      ricochet: boolean;
      friendlyFire: boolean;
      x: number;
      y: number;
    }
  | {
      type: "ram";
      tick: number;
      tankA: number;
      tankB: number;
      dmgA: number;
      dmgB: number;
      arcA: "front" | "side" | "rear";
      arcB: "front" | "side" | "rear";
      x: number;
      y: number;
    }
  | { type: "kill"; tick: number; killerId: number | null; victimId: number; cause: "shell" | "ram" | "zone"; selfKill: boolean; friendlyFire: boolean; ricochet: boolean; x: number; y: number }
  | { type: "reload"; tick: number; tankId: number; ammo: number; x: number; y: number }
  | { type: "zone_burn"; tick: number; tankId: number; hp: number; x: number; y: number }
  | { type: "fault"; tick: number; team: number; reason: string; disqualified: boolean };

export interface TacticalReplayFrame {
  tick: number;
  tanks: Array<{
    id: number;
    team: number;
    x: number;
    y: number;
    hullAngle: number;
    turretAngle: number;
    hp: number;
    ammo: number;
    reloadingProgress: number;
    alive: boolean;
    inBush: boolean;
  }>;
  shells: Array<{
    id: number;
    ownerId: number;
    ownerTeam: number;
    x: number;
    y: number;
    vx: number;
    vy: number;
    bouncesLeft: number;
  }>;
  smokes: TacticalSmoke[];
  safeZone: TacticalSafeZone;
  soundPings: Array<TacticalSoundPing & { targetTeam: number }>;
  exploredCells: [number[], number[]];
  visibleCells: [number[], number[]];
  /** Per team: the enemy tanks its strategy sees (`visibleEnemies`); absent in replays stored with frames before it. */
  spotted?: [number[], number[]];
  /** Per team: the enemy shells its strategy sees (`visibleShells`); absent like `spotted`. */
  spottedShells?: [number[], number[]];
  events: TacticalEvent[];
}

export interface ClassicActionTape {
  variant: "classic";
  /** Per tick: [drive, turn, fire(0|1)] per seat, or null when dead/idle. */
  ticks: Array<Array<[number, number, 0 | 1] | null>>;
  /** Sparse VM fault/DQ events (tick = -1 indicates init-time boot fault). */
  faults: Array<{ tick: number; seat: number; reason: string; disqualified: boolean }>;
  /** Runs of ticks a seat coasted while its decision computed: [seat, first tick, ticks]; absent when none or in older replays. */
  stalls?: Array<[number, number, number]>;
}

export interface TacticalActionTape {
  variant: "tactical-fog";
  /** Per tick: [drive, turn, turretTurn, fire(0|1)] for tanks 0..3, or null when dead/idle. */
  ticks: Array<Array<[number, number, number, 0 | 1] | null>>;
  /** Sparse VM fault/DQ events (tick = -1 indicates init-time boot fault). */
  faults: Array<{ tick: number; team: number; reason: string; disqualified: boolean }>;
  /** Runs of ticks a team coasted while its decision computed: [team, first tick, ticks]; absent when none or in older replays. */
  stalls?: Array<[number, number, number]>;
}

export type MatchActionTape = ClassicActionTape | TacticalActionTape;

export interface MatchReplay {
  variant?: GameVariant;
  seed: number;
  /** How the seed became the map: 1 point-symmetric, 2 random without symmetry. Absent = 1 (recorded before 2). */
  mapRevision?: number;
  arena: ArenaLayout;
  rules: ArenaRules;
  participants: MatchParticipant[];
  frames: ReplayFrame[];
  tacticalArena?: TacticalArenaLayout;
  tacticalRules?: TacticalRules;
  /** Tactical engine sight rules the match was played under; absent = 1 (pre symmetric smoke). */
  tacticalRulesRevision?: number;
  tacticalFrames?: TacticalReplayFrame[];
  /** Compact action-sequence tape allowing deterministic frontend/backend frame hydration. */
  actionTape?: MatchActionTape;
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
    /** Absent on reports stored before the stall estimate existed. */
    latency?: ValidationLatencyProfile;
  };
}

/** Validation-time decision timings and the stalls they would cost under the match charging rule. */
export interface ValidationLatencyProfile {
  /** "thread-cpu": normalized thread CPU like matches; "wall-clock": validator worker wall time. */
  measure: "thread-cpu" | "wall-clock";
  unitCpuMs: number;
  decisions: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  peakMs: number;
  /** Decisions that would take more than one tick (first call of each run weighted 0.35, ceil(ms / unit)). */
  stalledDecisions: number;
  /** Coasting ticks those decisions would cost in a match. */
  estimatedStalledTicks: number;
  /** Match ticks the sampled decisions would span, stalled ticks included. */
  estimatedMatchTicks: number;
  /** estimatedStalledTicks / estimatedMatchTicks. */
  stallFraction: number;
  maxThinkTicks: number;
}

export const DEFAULT_ENV_ID = "public";

export interface EnvironmentRecord {
  id: string;
  label: string;
  blindMode: boolean;
  createdAt: string;
}

export interface StrategyTelemetry {
  costUsd?: number | null;
  /** costUsd is a lower bound: some of the build's spend was never reported. */
  costIncomplete?: boolean;
  unmeteredRequests?: number;
  totalRequests?: number;
  inputTokens?: number | null;
  outputTokens?: number | null;
  cacheReadTokens?: number | null;
  /** Null when the provider gave no separate count; the reasoning is then part of outputTokens. */
  reasoningTokens?: number | null;
  cacheHitRate?: number | null;
  reasoningEffort?: string | null;
  effortsObserved?: string[];
  buildDurationSec?: number | null;
}

export type EvalCli = "claude" | "codex" | "copilot" | "pi" | "antigravity" | "grok";
export type EvalTarget = "cloud" | "local";
export type EvalPiProfile = "bare-v1" | "magic-memory-v1" | "magic-astra-v1";

export interface EvalPiCatalog {
  imageId: string;
  piVersion: string;
  magicVersion: string;
  profiles: EvalPiProfile[];
}

/** A published eval skill, pinned by the hash of its files at experiment creation. */
export interface EvalSkillPin {
  id: string;
  hash: string;
}

/** What /api/eval/skills lists: never the files themselves. */
export interface EvalSkillInfo extends EvalSkillPin {
  variant: GameVariant;
  description: string;
  fileCount: number;
}

/** The first inference request that carried a skill file's read marker. */
export interface EvalSkillRead {
  /** `<skill id>/<path in the skill>`, e.g. `tactical-fog-playbook-v1/SKILL.md`. */
  marker: string;
  /** 1-based ordinal of the inference request within its attempt. */
  request: number;
  at: string;
  /** The task attempt that first carried it. */
  attempt?: number;
}

export interface EvalCompetitorSpec {
  key: string;
  cli: EvalCli;
  /** Omission means the CLI's normal behavior, not a verified bare session. */
  harnessProfile?: EvalPiProfile;
  /** Skills mounted into every one of this competitor's sandboxes; absent means none. */
  skills?: EvalSkillPin[];
  model: string;
  reasoningEffort?: string;
  label?: string;
}

/** A competitor as an operator requests it: skills by id; the server pins them. */
export type EvalCompetitorInput = Omit<EvalCompetitorSpec, "skills"> & { skills?: string[] };

export type EvalRunStatus =
  | "queued"
  | "running"
  | "pausing"
  | "paused"
  | "awaiting_budget"
  | "awaiting_provider"
  /** Every round is done; the server is running the final evaluation, which needs no Runner. */
  | "evaluating"
  | "completed"
  | "failed"
  | "cancelled";

export type EvalTaskStatus =
  | "queued"
  | "coding"
  | "submitted"
  | "failed"
  | "cancelled";

/** A Runner host's memory as its last heartbeat reported it. */
export interface EvalRunnerMemory {
  totalGb: number;
  availableGb?: number;
  /** Kept free on top of the sandboxes (`EVAL_MEMORY_RESERVE_GB`). */
  reserveGb?: number;
}

/** One sandbox launch of a task. */
export interface EvalTaskAttempt {
  attempt: number;
  cliVersion?: string;
  /** Saved before the launch, so a launch that never reports back keeps its start. */
  startedAt: string;
  /** When the attempt's seat expired and its sandbox was due to stop; absent without a time limit. */
  deadlineAt?: string;
  /** Null while running. For an attempt cut off with its Runner, the last heartbeat or state the server saw. */
  endedAt: string | null;
  activeSec: number | null;
  /** This attempt's known spend; null until its bill settles. */
  costUsd: number | null;
  costIncomplete?: boolean;
  exitCode: number | null;
  reason: "completed" | "interrupted" | "timeout" | "error" | null;
}

export interface EvalCompetitorRoundState {
  round: number;
  competitorKey: string;
  cli: EvalCli;
  cliVersion?: string;
  harnessProfile?: EvalPiProfile;
  /** Names observed on a profiled session's first model request. */
  profileTools?: string[];
  /** The competitor's pinned skills. */
  skills?: EvalSkillPin[];
  /** First sighting per skill file in the agent's model requests over all attempts; absent until a run reports it. */
  skillReads?: EvalSkillRead[];
  model: string;
  reasoningEffort: string;
  strategyName: string;
  status: EvalTaskStatus;
  strategyId: string | null;
  parentStrategyId: string | null;
  /** The first attempt's start. */
  startedAt: string | null;
  finishedAt: string | null;
  /** Active time summed over every attempt, including interrupted ones. */
  durationSec: number | null;
  /** While coding: the live duration's origin, i.e. this run's start minus earlier attempts' durationSec. */
  runningSince?: string;
  /** Seats issued to this task's attempts; only submissions under them count. */
  seatIds?: string[];
  /** The latest attempt's deadline: its start plus what the time limit had left. */
  deadlineAt?: string;
  /** Strategies its seats submitted, with the first and last submission times, as of the final reconcile. */
  submissionCount?: number;
  firstSubmittedAt?: string;
  lastSubmittedAt?: string;
  /** Known spend; with costIncomplete it is only a subtotal. */
  costUsd: number | null;
  /** Some of this task's spend was never reported, so costUsd is a lower bound. */
  costIncomplete?: boolean;
  unmeteredRequests?: number;
  totalRequests?: number;
  /** The task was coding at interruption, possibly before its start time was published. */
  costPending?: boolean;
  /** Host receipt for an attempt in progress. Observed charges are already in the experiment subtotal. */
  pendingBill?: { id: string; attempt: number; observedUsd: number; priorIncomplete: boolean };
  /** The CLI finished successfully before registration; reconcile or validate its draft without relaunching. */
  fallbackPending?: boolean;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens?: number | null;
  /** Null when the provider gave no separate count; the reasoning is then part of outputTokens. */
  reasoningTokens?: number | null;
  cacheHitRate: number | null;
  effortsObserved: string[];
  summary: string;
  error: string | null;
  /** Guide revision assigned at the first launch; absent on tasks that never launched. */
  promptVersion?: string;
  /** Content hash of the engine reference written into the workspace for the latest launch. */
  referenceHash?: string;
  /** Sandbox launches so far, including a transient-failure retry. */
  attempts?: number;
  /** One record per launch, oldest first; absent on tasks launched before records existed. */
  attemptLog?: EvalTaskAttempt[];
  /** Reconcile prior submissions before continuing in the kept workspace. */
  retryPending?: boolean;
}

export interface EvalRoundSummary {
  round: number;
  status: "pending" | "coding" | "paused" | "awaiting_budget" | "awaiting_provider" | "tournament" | "completed" | "failed" | "cancelled";
  tournamentId: string | null;
  tournamentKey?: string;
  tournamentRetried?: boolean;
  tournamentName: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  /** Seed of the round's shuffled launch order; absent when every competitor starts at once. */
  dispatchSeed?: number;
  tasks: EvalCompetitorRoundState[];
}

export interface EvalExperimentRecord {
  id: string;
  /** Records created before routing belong to Cloud. A Local assignment survives every claim. */
  executionTarget?: EvalTarget;
  targetRunnerId?: string;
  envId: string;
  gameVariant: GameVariant;
  name: string;
  status: EvalRunStatus;
  totalRounds: number;
  currentRound: number;
  /** Feedback seeds per pair; only experiments created before feedbackGamesPerStrategy have it. */
  seedCount?: number;
  /** Games each strategy plays in a feedback tournament; the server sizes each tournament's seeds from it. */
  feedbackGamesPerStrategy?: number;
  /** Games each strategy plays in the final evaluation, planned for every competitor in every round. */
  finalGamesPerStrategy?: number;
  /** Fresh seeds each pair plays in the final evaluation (both seats), fixed at creation from finalGamesPerStrategy. */
  finalSeedsPerPair?: number;
  swapSeats: boolean;
  concurrency: number;
  /** Older records used the sandbox's two-CPU default. */
  sandboxCpus?: number;
  /** Memory limit per sandbox, without swap. Older records used the sandbox's 2 GB default. */
  sandboxMemoryGb?: number;
  /** Sandboxes the Runner had launching or running at its last report; compare with concurrency. */
  liveSandboxes?: number;
  cpuRevision?: number;
  cpuStatus?: "pending" | "applied" | "failed";
  timeoutSec: number;
  maxTotalCostUsd: number;
  competitors: EvalCompetitorSpec[];
  /** One immutable image for all explicitly profiled seats, rounds and retries. */
  piCatalog?: EvalPiCatalog;
  /** Guides pinned at creation for every round; absent on experiments created before pinning. */
  promptVersions?: { initial: string; iterate: string };
  rounds: EvalRoundSummary[];
  totalCostUsd: number;
  /** totalCostUsd is only the known subtotal when a provider did not report pricing. */
  costIncomplete?: boolean;
  runnerId: string | null;
  /** Times recovery requeued this experiment after its Runner went silent; a released claim does not count. */
  autoResumes?: number;
  /** Every fresh claim fences late reports from an earlier one, even on the same runner. */
  claimGeneration?: number;
  /** An outage is latched until an operator resumes the original matrix. */
  unavailableModels?: string[];
  /** A missing pinned image is not an outage of every seat using its model. */
  unavailableProfiles?: EvalPiProfile[];
  /** Harnesses whose images could not mount skills for the seats that have them. */
  unavailableSkills?: EvalCli[];
  /** Seeds per pair (both seats) in the final evaluation of experiments created before finalSeedsPerPair. */
  finalSeedCount?: number;
  /** The only official score. Round tournaments are feedback for the agents. */
  finalEvaluation?: EvalFinalEvaluation;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

/** What the server records for a seat's submissions, whatever the request says. */
export interface EvalSeatStamp {
  gameVariant: GameVariant;
  name: string;
  model: string;
  agentHarness: string;
  promptVersion: string;
  parentStrategyId: string | null;
  basedOnTournamentId: string | null;
  iterationRound: number;
  /** Earlier rounds' tournaments the seat may inspect. */
  priorTournamentIds: string[];
}

/** One task attempt's submission identity; its key is stored only as a hash. */
export interface EvalSeat {
  id: string;
  experimentId: string;
  envId: string;
  round: number;
  competitorKey: string;
  attempt: number;
  claimGeneration: number;
  stamp: EvalSeatStamp;
  expiresAt: string;
  revokedAt: string | null;
  createdAt: string;
}

/** A point estimate and its 95% percentile interval from the (pair, seed) cluster bootstrap. */
export interface EvalEstimate {
  value: number;
  lo: number;
  hi: number;
  /** Lineages a harness mean covers. */
  n?: number;
}

export interface EvalFinalStrategy {
  strategyId: string;
  name: string;
  round: number;
  /** The competitorKey whose rounds form this strategy's lineage. */
  lineage: string;
  /** "cli / model @ effort". */
  harness: string;
  rank: number;
  tied?: boolean;
  wins: number;
  draws: number;
  losses: number;
  games: number;
  /** Mean score (win 1, draw ½, loss 0) against every other strategy in the final evaluation. */
  score: EvalEstimate;
  /** Share of bootstrap replicates with this strategy on top; a shared top splits the replicate. */
  pFirst: number;
  /** Bradley-Terry companion scale, 1000 + 400·log10(strength). */
  bt: EvalEstimate;
}

export interface EvalFinalLineage {
  lineage: string;
  harness: string;
  /** The lineage's R1 score: its starting level. */
  r1: EvalEstimate | null;
  /** score(child) − score(parent) for rounds 2+, with both scores from the same replicates; null where the lineage stopped. */
  gains: Array<{ round: number; gain: EvalEstimate | null }>;
  /** Score of the lineage's last-round strategy; null if it did not reach the last round. */
  final: EvalEstimate | null;
  /** Mean score over the lineage's strategies. */
  mean: EvalEstimate;
}

/**
 * Means over a harness's lineages, each carrying the n it covers: every lineage has R1 and a mean, only those
 * that reached the last round have a final and a gain. Intervals resample those lineages and the seeds.
 */
export interface EvalFinalHarness {
  /** "cli / model @ effort". */
  harness: string;
  lineages: number;
  mean: EvalEstimate;
  r1: EvalEstimate | null;
  /** Final-round score minus R1 score. */
  gain: EvalEstimate | null;
  final: EvalEstimate | null;
}

/** Means over the lineages that share one factor of a crossed design: a model across CLIs, or a CLI across models. */
export interface EvalFinalGroup {
  /** "model @ effort" or the CLI. */
  label: string;
  lineages: number;
  mean: EvalEstimate;
  r1: EvalEstimate | null;
  /** Final-round score minus R1 score. */
  gain: EvalEstimate | null;
  final: EvalEstimate | null;
}

export interface EvalFinalResults {
  computedAt: string;
  replicates: number;
  /** Distinct seeds across all pairs. */
  seeds: number;
  /** (pair, seed) clusters the bootstrap resamples; absent from results scored on whole seeds. */
  clusters?: number;
  games: number;
  /** Every Bradley-Terry fit, the point and each replicate, met its tolerance. */
  btConverged: boolean;
  strategies: EvalFinalStrategy[];
  lineages: EvalFinalLineage[];
  /** Only harnesses with two or more lineages. */
  harnesses: EvalFinalHarness[];
  /**
   * Only when competitors cross models with CLIs: by model across CLIs, and by CLI across models. Absent from results
   * scored before groups; their bootstrap uses a stream of its own, so adding them leaves every other number unchanged.
   */
  models?: EvalFinalGroup[];
  clis?: EvalFinalGroup[];
}

/**
 * Part of the final evaluation: the pairs new once a round's submissions are final, each on fresh seeds of its own.
 * The last round's stage holds every pair no earlier stage covers.
 */
export interface EvalFinalStage {
  round: number;
  tournamentId: string;
  pairs: number;
  status: "running" | "completed" | "failed" | "cancelled";
  /** Tournament runs of these pairs and seeds so far; only a failed run is rerun, a restart resumes one. */
  attempts: number;
}

export interface EvalFinalEvaluation {
  /** A failed or cancelled evaluation can be started again. */
  status: "running" | "completed" | "failed" | "cancelled";
  trigger: "auto" | "manual";
  /** The single tournament's seeds, shared by every pair; only evaluations from before stages have them. */
  seeds?: number[];
  /** Strategies the evaluation covers so far; all submissions once the last round ends. */
  strategyIds: string[];
  /** The single tournament of an evaluation from before stages. */
  tournamentId?: string;
  attempts?: number;
  /** In creation order; seeds are crypto-random, drawn after both strategies of a pair were submitted, and new to the environment. */
  stages?: EvalFinalStage[];
  startedAt: string;
  finishedAt: string | null;
  errorMessage: string | null;
  /** Computed once, from every stage's completed tournament. */
  results?: EvalFinalResults;
}

export type PromptKind = "initial" | "iterate";

export interface PromptRecord {
  envId: string;
  version: string;
  gameVariant: GameVariant;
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
  envId: string;
  gameVariant: GameVariant;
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
  /** Its code reaches environment admins only; others read `code: ""` and cannot change or delete it. */
  codeProtected: boolean;
  /** Imported copies: the strategy and environment copied from. Admin views only (an env ID is a capability). */
  sourceStrategyId?: string | null;
  sourceEnvId?: string | null;
  validation: ValidationReport;
  telemetry?: StrategyTelemetry | null;
  /** Auto Eval seat that registered it; null for submissions without a seat key. */
  seatId?: string | null;
  /** Latest submission of this record; resubmitting the same code under the same identity refreshes it. */
  submittedAt?: string;
  /** In strategy lists: the submission of the same Auto Eval task that counts instead of this one. */
  supersededBy?: string;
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
    /** Matches in scope that count (no strategy in two seats). W-D-L, kills, faults, timing and byOpponent cover all of them. */
    eligibleMatches: number;
    /** Newest eligible matches whose replays feed death causes, ricochet/self kills, survival and samples. */
    matchesAnalyzed: number;
    /** True when replay diagnostics cover fewer matches than eligibleMatches. */
    truncated: boolean;
    /** Same-strategy (self-play) records in scope: still replayable, excluded from every statistic. */
    excludedMatches: number;
  };
  summary: {
    wins: number;
    draws: number;
    losses: number;
    winRate: number;
    kills: number;
    ricochetKills: number;
    /** Own tanks destroyed by own-team shells (tankDeathsByCause.selfHit + friendlyFire). */
    selfKills: number;
    /** = tankDeathsByCause.directFire */
    deathsByDirect: number;
    /** = tankDeathsByCause.ricochet */
    deathsByRicochet: number;
    /** Own tanks destroyed in analyzed matches, by cause (Tactical counts up to 2 per match). */
    tankDeathsByCause: {
      /** Enemy shell without a bounce. */
      directFire: number;
      /** Enemy shell after at least one bounce. */
      ricochet: number;
      zone: number;
      /** Ramming, with an enemy or an ally. */
      collision: number;
      /** The tank's own shell. */
      selfHit: number;
      /** An ally's shell. */
      friendlyFire: number;
    };
    faults: number;
    stalledTicks?: number;
    avgStalledTicks?: number;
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
    /** Shares its rank with another entry. */
    tied?: boolean;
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
  /** The seeds the request played, in order: those it named, or fresh random ones. Name them to replay the same maps. */
  seeds: number[];
  /** Games finished; fewer than requestedGames when the request stopped early (see stopReason). */
  totalGames: number;
  requestedGames: number;
  truncated: boolean;
  stopReason?: "time_budget" | "client_closed" | "cancelled";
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

export type SparringJobStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled";

export interface SparringJobView {
  id: string;
  status: SparringJobStatus;
  /** Jobs of the same session that start before this one. */
  queuePosition: number;
  progress: { gamesDone: number; gamesTotal: number };
  /** Match time used and allowed; queue time is not counted. */
  usedMs: number;
  budgetMs: number;
  gameVariant: GameVariant;
  seeds: number[];
  swapSeats: boolean;
  maxTicks: number;
  opponentIds: string[];
  /** Partial while running; null until the candidate is validated. */
  report: SparringReport | null;
  error: string | null;
  /** The report of the source that failed validation. */
  validation: ValidationReport | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface MatchHighlights {
  ricochetKills: number;
  selfKills: number;
  zoneKills: number;
  bounces: number;
  shots: number;
  rearHits?: number;
  ramHits?: number;
  resupplies?: number;
  ricochetHits?: number;
}

export interface MatchSummary {
  id: string;
  envId: string;
  gameVariant: GameVariant;
  tournamentId: string | null;
  seed: number;
  mode: string;
  participants: MatchParticipant[];
  winnerStrategyId: string | null;
  winnerName: string | null;
  outcome: "win" | "draw";
  totalTicks: number;
  durationMs: number;
  highlights?: MatchHighlights;
  /** The tournament worker that ran it ("ailearn-local" for the server); absent for other matches. */
  workerId?: string;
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
  /**
   * Standing by unrounded rating, then head-to-head; tied entries share it. Absent on entries without games,
   * which come last, on provisional entries and on standings stored before ranks.
   */
  rank?: number;
  tied?: boolean;
  /** In a leaderboard of every game: fewer than `LEADERBOARD_MIN_GAMES`, so unranked and after the ranked entries. */
  provisional?: boolean;
  wins: number;
  draws: number;
  losses: number;
  games: number;
  /** Mean score (win 1, draw ½, loss 0). Absent on standings stored before it; winRate is the same in percent. */
  score?: number;
  winRate: number;
  kills: number;
  faults: number;
  /** In leaderboards: the submission of the same Auto Eval task that counts instead of this one. */
  supersededBy?: string;
}

/** Which games a leaderboard rates: an Auto Eval final evaluation only, or every recorded game. */
export type LeaderboardScope = "final" | "all";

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

/** One pair of an explicit pair list and the seeds it plays (each in both seats). */
export interface TournamentPair {
  a: string;
  b: string;
  seeds: number[];
}

/** What a CPU-bound thread runs; each class gets a fair share of its host's thread budget. */
export type ThreadClass = "tournament" | "sparring" | "validation" | "match";

/** A host's CPU-bound threads (match workers and validations): at most `size` run at once. */
export interface ThreadBudgetStatus {
  size: number;
  inUse: number;
  running: Record<ThreadClass, number>;
  waiting: Record<ThreadClass, number>;
}

/** How a host's CPU-speed normalization was obtained (`src/sandbox/cpuCalibration.ts`). */
export interface CpuCalibrationInfo {
  /** normalizedMs = rawThreadCpuMs * scale. */
  scale: number;
  /** "measured" by the benchmark once per process, or "pinned" by the CPU_SCALE environment variable. */
  source: "measured" | "pinned";
  /** Benchmark trials behind a measured scale. */
  trials?: number;
  /** How much slower the median trial ran than the 3rd-percentile one the scale comes from, in percent. */
  spreadPct?: number;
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
  /** 2 leases chunks; 1 is a pre-chunk worker, still served chunks through its whole-tournament claim. */
  protocol?: 1 | 2;
  platform?: string | null;
  /** The worker's CPU-speed normalization; null when it reports none (pre-chunk or non-Linux workers). */
  cpuScale?: number | null;
  /** How the worker obtained `cpuScale`; null from workers that predate it. */
  cpuCalibration?: CpuCalibrationInfo | null;
  slots?: number | null;
  /** Why the worker may not lease tournament chunks; null when it may. */
  ineligibleReason?: string | null;
  leasedMatches?: number;
  tournamentCount?: number;
  /** Only for worker or console callers: tournament ids span private environments. */
  tournamentIds?: string[];
  /** Tournament matches it reported since the server started. */
  matchesRecorded?: number;
  /** False for a worker started with `WORKER_BACKGROUND=0`, which never gets background chunks. */
  acceptsBackground?: boolean;
  /** The worker's own thread budget as of its last heartbeat; absent from workers that predate it. */
  threadBudget?: ThreadBudgetStatus | null;
}

/** A chunk of one tournament's plan, leased by a protocol-2 worker. */
export interface ComputeLease {
  leaseId: string;
  tournamentId: string;
  name: string;
  items: TournamentPlanItem[];
  /** The full roster; omitted when the worker listed the tournament as cached. */
  strategies?: StrategyRecord[];
  leaseTimeoutMs: number;
}

export interface ComputeMatchAck {
  /** False when another result for this plan index was recorded first. */
  recorded: boolean;
  /** False once the lease expired or was released: skip its remaining matches. */
  leaseActive: boolean;
  done: boolean;
  completedMatches: number;
  totalMatches: number;
}

export interface ComputeStatusResponse {
  heavyThreshold: number;
  heavyCpuSecThreshold?: number;
  /** True when at least one online worker may lease tournament chunks. */
  remoteOnline: boolean;
  local?: {
    cores: number;
    loadAvg1m: number;
    freeMemMb: number;
    threadBudget?: ThreadBudgetStatus;
    cpuCalibration?: CpuCalibrationInfo;
  };
  workers: ComputeWorkerInfo[];
  sparring?: SparringRelayStatus;
}

/** Runs and fallbacks count games since the server started; a fallback is a game a remote worker handed back. */
export interface SparringRelayStatus {
  idleRemoteSlots: number;
  busyRemoteSlots: number;
  localSlots: number;
  busyLocalSlots: number;
  remoteRuns: number;
  localRuns: number;
  remoteFallbacks: number;
  queuedJobs: number;
  runningJobs: number;
  /** Games not yet started across queued and running jobs. */
  queueDepth: number;
  activePrincipals: number;
}

export interface TournamentSummary {
  id: string;
  envId: string;
  gameVariant: GameVariant;
  name: string;
  mode: "1v1" | "ffa";
  strategyIds: string[];
  /** Shared by every pair; empty for a tournament with an explicit pair list. */
  seeds: number[];
  swapSeats: boolean;
  /** Set when the tournament plays only an explicit list of pairs, each on its own seeds. */
  pairCount?: number;
  /** Background work: leased only to remote workers that have nothing else to run, never run by the server. */
  background?: boolean;
  status: "queued" | "running" | "completed" | "failed";
  totalMatches: number;
  completedMatches: number;
  /** "remote" leases chunks to every eligible worker; rows stored as "feng-learn" are read as "remote". */
  computeTarget: "local" | "remote";
  /** The worker that most recently took a chunk ("ailearn-local" for the server). */
  workerId?: string | null;
  /** Matches recorded per worker. */
  workerMatches?: Record<string, number>;
  /** Workers holding a chunk right now. */
  activeWorkers?: string[];
  /** Workers that ran matches without reporting platform and CPU calibration. */
  uncalibratedWorkers?: string[];
  estTotalCpuSec?: number;
  effectiveConcurrency?: number;
  routingReason?: string;
  errorMessage?: string | null;
  standings: RatingEntry[];
  matrix: Record<string, Record<string, HeadToHeadCell>>;
  /** Absent from lists and summary polls: it grows with entries squared times seeds. */
  matchIds?: string[];
  /** Set on reads in an Auto Eval environment: only the final evaluation is official. */
  evalRole?: "feedback" | "final";
  createdAt: string;
  updatedAt?: string;
}
