import type {
  MatchEvent,
  MatchParticipant,
  MatchReplay,
  StrategyAction,
  StrategyRecord
} from "../shared/types.js";
import { DEFAULT_RULES, TankSimulation } from "../engine/index.js";
import { StrategyWorkerClient, TICK_TIMEOUT_MS } from "./validator.js";

const MAX_STRIKES = 3;

export async function runMatch(
  strategies: StrategyRecord[],
  seed: number,
  maxTicks = DEFAULT_RULES.maxTicks
): Promise<{ replay: MatchReplay; durationMs: number }> {
  const started = performance.now();
  const sim = new TankSimulation(
    seed,
    strategies.map((s) => ({ strategyId: s.id, name: s.name })),
    { ...DEFAULT_RULES, maxTicks }
  );

  const clients: Array<StrategyWorkerClient | null> = [];
  const strikes = new Array<number>(strategies.length).fill(0);
  const totalTickMs = new Array<number>(strategies.length).fill(0);
  const tickCounts = new Array<number>(strategies.length).fill(0);
  const maxTickMs = new Array<number>(strategies.length).fill(0);
  const disqualifiedReason = new Array<string | undefined>(strategies.length).fill(undefined);

  try {
    // Initialize workers in parallel
    const initResults = await Promise.all(
      strategies.map((s) => StrategyWorkerClient.create(s.code, TICK_TIMEOUT_MS))
    );

    const bootEvents: MatchEvent[] = [];
    for (let i = 0; i < initResults.length; i++) {
      const r = initResults[i];
      if (!r.client) {
        clients.push(null);
        disqualifiedReason[i] = r.error || "Worker init failed";
        sim.tanks[i].faults++;
        sim.disqualifyTank(i, disqualifiedReason[i]!, bootEvents);
      } else {
        clients.push(r.client);
        const reset = await r.client.reset({
          seed,
          seat: i,
          totalTanks: strategies.length,
          strategyName: strategies[i].name
        });
        if (!reset.ok) {
          r.client.dispose();
          clients[i] = null;
          disqualifiedReason[i] = reset.error || "init() threw error";
          sim.tanks[i].faults++;
          sim.disqualifyTank(i, disqualifiedReason[i]!, bootEvents);
        }
      }
    }

    const frames = [sim.captureFrame(bootEvents)];

    while (!sim.done) {
      const preEvents: MatchEvent[] = [];
      const actions: Array<StrategyAction | null> = new Array(strategies.length).fill(null);

      // Evaluate all alive tanks concurrently per tick
      await Promise.all(
        sim.tanks.map(async (tank, i) => {
          if (!tank.alive) return;
          const client = clients[i];
          if (!client) return;

          const state = sim.buildStateForTank(i);
          const res = await client.decide(state, 60);
          tickCounts[i]++;
          totalTickMs[i] += res.elapsedMs;
          if (res.elapsedMs > maxTickMs[i]) maxTickMs[i] = res.elapsedMs;

          if (res.ok && res.action) {
            strikes[i] = 0;
            actions[i] = res.action;
          } else {
            strikes[i]++;
            tank.faults++;
            const reason = res.error || "Invalid action";
            if (res.timedOut || strikes[i] >= MAX_STRIKES) {
              disqualifiedReason[i] = reason;
              client.dispose();
              clients[i] = null;
              sim.disqualifyTank(i, reason, preEvents);
            } else {
              preEvents.push({
                type: "fault",
                tick: sim.tick,
                tankId: i,
                reason,
                disqualified: false
              });
              actions[i] = { drive: 0, turn: 0, fire: false };
            }
          }
        })
      );

      frames.push(sim.step(actions, preEvents));
    }

    const participants: MatchParticipant[] = sim.tanks.map((t, i) => ({
      seat: i,
      strategyId: strategies[i].id,
      name: strategies[i].name,
      version: strategies[i].version,
      model: strategies[i].model,
      promptVersion: strategies[i].promptVersion,
      color: t.color,
      alive: t.alive,
      kills: t.kills,
      faults: t.faults,
      avgTickMs: tickCounts[i] > 0 ? Number((totalTickMs[i] / tickCounts[i]).toFixed(3)) : 0,
      maxTickMs: Number(maxTickMs[i].toFixed(3)),
      disqualifiedReason: disqualifiedReason[i]
    }));

    const replay: MatchReplay = {
      seed,
      arena: sim.arena,
      rules: sim.rules,
      participants,
      frames,
      winnerSeat: sim.winnerSeat,
      winnerStrategyId: sim.winnerSeat !== null ? strategies[sim.winnerSeat].id : null,
      outcome: sim.outcome,
      totalTicks: sim.tick
    };

    return { replay, durationMs: Math.round(performance.now() - started) };
  } finally {
    for (const c of clients) {
      c?.dispose();
    }
  }
}
