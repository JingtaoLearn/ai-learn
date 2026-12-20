import os from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getSharedMatchPool } from "../src/sandbox/matchPool.js";
import { runMatch } from "../src/sandbox/runner.js";
import { defaultThreadBudgetSize, hostThreadBudget, ThreadBudget, type ThreadClass } from "../src/sandbox/threadBudget.js";

const idle = { tournament: 0, sparring: 0, validation: 0, match: 0 };

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("thread budget", () => {
  it("runs at most its size and serves each class in request order", async () => {
    const budget = new ThreadBudget(2);
    const first = await budget.acquire("tournament");
    await budget.acquire("sparring");
    const granted: string[] = [];
    const queued = ["a", "b"].map((name) => budget.acquire("tournament").then((release) => (granted.push(name), release)));
    expect(budget.status()).toEqual({
      size: 2, inUse: 2, running: { ...idle, tournament: 1, sparring: 1 }, waiting: { ...idle, tournament: 2 }
    });

    first();
    first();
    await queued[0];
    expect(granted).toEqual(["a"]);
    expect(budget.status()).toMatchObject({ inUse: 2, waiting: { tournament: 1 } });
  });

  it("gives a freed thread to the waiting class that runs the fewest, so a long queue cannot starve another", async () => {
    const budget = new ThreadBudget(4);
    const held = await Promise.all(Array.from({ length: 4 }, () => budget.acquire("tournament")));
    const order: string[] = [];
    const wait = (threadClass: ThreadClass, name: string) =>
      budget.acquire(threadClass).then((release) => (order.push(name), release));
    // Ten tournament games are queued before the first sparring game asks.
    const tournament = Array.from({ length: 10 }, (_, i) => wait("tournament", `t${i}`));
    const sparring = Array.from({ length: 4 }, (_, i) => wait("sparring", `s${i}`));

    for (const release of held) release();
    await Promise.all([...tournament.slice(0, 2), ...sparring.slice(0, 2)]);
    expect(order).toEqual(["s0", "s1", "t0", "t1"]);
    expect(budget.status()).toMatchObject({ inUse: 4, running: { tournament: 2, sparring: 2 }, waiting: { tournament: 8, sparring: 2 } });
  });

  it("drops a waiter whose caller gave up without taking a thread", async () => {
    const budget = new ThreadBudget(1);
    const held = await budget.acquire("tournament");
    const caller = new AbortController();
    const waiting = budget.acquire("validation", caller.signal, () => new Error("gave up"));
    caller.abort();
    await expect(waiting).rejects.toThrow("gave up");
    await expect(budget.acquire("validation", AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });

    held();
    expect(budget.status()).toEqual({ size: 1, inUse: 0, running: idle, waiting: idle });
  });

  it("takes its size from MATCH_THREAD_BUDGET, else the cores this process may use", () => {
    vi.stubEnv("MATCH_THREAD_BUDGET", "3");
    expect(defaultThreadBudgetSize()).toBe(3);
    vi.stubEnv("MATCH_THREAD_BUDGET", "0");
    expect(defaultThreadBudgetSize()).toBe(os.availableParallelism());
  });
});

describe("matches on the host thread budget", () => {
  it("sizes the shared match pool to the budget", () => {
    expect(getSharedMatchPool().maxWorkers).toBe(hostThreadBudget().size);
  });

  it("holds a thread of the match's class until the match ends, even when it fails", async () => {
    let fail!: (err: Error) => void;
    vi.spyOn(getSharedMatchPool(), "runMatch").mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
    const match = runMatch([], 1, undefined, undefined, "sparring");
    await vi.waitFor(() => expect(hostThreadBudget().status().running).toEqual({ ...idle, sparring: 1 }));

    fail(new Error("worker crashed"));
    await expect(match).rejects.toThrow("worker crashed");
    expect(hostThreadBudget().status().inUse).toBe(0);
  });

  it("cancels a match that is still waiting for a thread", async () => {
    const budget = hostThreadBudget();
    const held = await Promise.all(Array.from({ length: budget.size }, () => budget.acquire("tournament")));
    const started = vi.spyOn(getSharedMatchPool(), "runMatch");
    const caller = new AbortController();
    const match = runMatch([], 1, undefined, caller.signal, "sparring");
    expect(budget.status().waiting.sparring).toBe(1);

    caller.abort();
    await expect(match).rejects.toMatchObject({ name: "AbortError" });
    expect(started).not.toHaveBeenCalled();
    for (const release of held) release();
    expect(budget.status().inUse).toBe(0);
  });
});
