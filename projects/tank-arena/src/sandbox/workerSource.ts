import { REALM_RANDOM_SOURCE } from "../engine/prng.js";

/**
 * Self-contained Worker thread source executed with `new Worker(WORKER_SOURCE, { eval: true })`.
 * Runs untrusted strategy code inside a strictly isolated `node:vm` Realm with ZERO host objects
 * injected into the sandbox and JSON-only cross-Realm serialization.
 * Supports both Classic (`decide`) and Tactical Fog (`decideSquad` / `decide`) modes.
 */
export const STRATEGY_WORKER_SOURCE = `
"use strict";
const { parentPort, workerData } = require("node:worker_threads");
const vm = require("node:vm");

const {
  code, mode = "classic", tickTimeoutMs = 25, initTimeoutMs, threadCpu = false, cpuScale = 1,
  tickWallMs = tickTimeoutMs, initWallMs = initTimeoutMs, randomSeed = 0
} = workerData;

// Guards the harness setup against hangs; not a strategy budget, so it must survive a saturated host.
const HARNESS_TIMEOUT_MS = 1000;

// As cpuCalibration.readThreadCpuUs: the process-wide read first adds the CPU time since the last scheduler tick.
const readCpuUs = threadCpu && typeof process.threadCpuUsage === "function"
  ? () => { process.cpuUsage(); const u = process.threadCpuUsage(); return u.user + u.system; }
  : null;

// Same rule as genericDriver.runCappedCall: on thread CPU a call runs on to its wall-clock limit and faults only if
// its normalized CPU exceeded the cap; otherwise the cap is the call's wall-clock vm timeout.
function runCapped(run, capMs, wallMs, label) {
  const t0 = performance.now();
  const c0 = readCpuUs ? readCpuUs() : 0;
  let value;
  let error;
  try {
    value = run(readCpuUs ? wallMs : capMs);
  } catch (err) {
    error = err && err.message ? String(err.message) : String(err);
  }
  const elapsedMs = performance.now() - t0;
  const cpuMs = (readCpuUs ? (readCpuUs() - c0) / 1000 : elapsedMs) * cpuScale;
  const stopped = error !== undefined && error.startsWith("Script execution timed out");
  if (readCpuUs && (stopped || cpuMs > capMs)) {
    const why = stopped
      ? "still running after " + wallMs + " ms of wall-clock time"
      : Math.round(cpuMs) + " ms of normalized CPU is over the " + capMs + " ms hard cap";
    return { error: label + " timed out: " + why + ".", timedOut: true, elapsedMs, cpuMs };
  }
  return { value, error, timedOut: error !== undefined && error.includes("timed out"), elapsedMs, cpuMs };
}

// Same realm hardening and seeded Math.random as genericDriver.createDriverRealm, so validation sees the match environment.
function buildIsolatedRealm(randomSeed) {
  const ctx = vm.createContext(Object.create(null), {
    codeGeneration: { strings: false, wasm: false },
    microtaskMode: "afterEvaluate"
  });
  Object.defineProperty(ctx, "__argJson", { value: "", writable: true });
  vm.runInContext(\`
    "use strict";
    delete globalThis.FinalizationRegistry;
    delete Atomics.wait;
    delete Atomics.waitAsync;
    ${REALM_RANDOM_SOURCE}
    let __mem = Object.create(null);
    let __decideFn = null;
    let __initFn = null;
    function __resetMem() {
      __mem = Object.create(null);
    }
    function __invokeInit(metaJson) {
      if (typeof __initFn === "function") {
        __initFn(JSON.parse(metaJson), __mem);
      }
    }
    function __invokeDecide(stateJson) {
      const res = __decideFn(JSON.parse(stateJson), __mem);
      return JSON.stringify(res);
    }
  \`, ctx, { timeout: HARNESS_TIMEOUT_MS });
  ctx.__argJson = String(randomSeed >>> 0);
  seedScript.runInContext(ctx, { timeout: HARNESS_TIMEOUT_MS });
  ctx.__argJson = "";
  return ctx;
}

const seedScript = new vm.Script("__seedRandom(+__argJson)", { filename: "worker-random.js" });
const initScript = new vm.Script("__invokeInit(__argJson)", { filename: "worker-init.js" });
const decideScript = new vm.Script("__invokeDecide(__argJson)", { filename: "worker-tick.js" });

let ctx;
let strategyScript;
let hasInit = false;

try {
  ctx = buildIsolatedRealm(randomSeed);
  const wrapper = mode === "tactical-fog"
    ? \`
      "use strict";
      (() => {
        const exports = {};
        const module = { exports };
        \${code}
        if (typeof decideSquad === "function") __decideFn = decideSquad;
        else if (typeof decide === "function") __decideFn = decide;
        else if (typeof module.exports === "function") __decideFn = module.exports;
        else if (module.exports && typeof module.exports.decideSquad === "function") __decideFn = module.exports.decideSquad;
        else if (module.exports && typeof module.exports.decide === "function") __decideFn = module.exports.decide;
        else if (typeof exports.decideSquad === "function") __decideFn = exports.decideSquad;
        else if (typeof exports.decide === "function") __decideFn = exports.decide;

        if (typeof init === "function") __initFn = init;
        else if (module.exports && typeof module.exports.init === "function") __initFn = module.exports.init;
        else if (typeof exports.init === "function") __initFn = exports.init;
      })();
      JSON.stringify({ hasDecide: typeof __decideFn === "function", hasInit: typeof __initFn === "function" });
    \`
    : \`
      "use strict";
      (() => {
        const exports = {};
        const module = { exports };
        \${code}
        if (typeof decide === "function") __decideFn = decide;
        else if (typeof module.exports === "function") __decideFn = module.exports;
        else if (module.exports && typeof module.exports.decide === "function") __decideFn = module.exports.decide;
        else if (typeof exports.decide === "function") __decideFn = exports.decide;

        if (typeof init === "function") __initFn = init;
        else if (module.exports && typeof module.exports.init === "function") __initFn = module.exports.init;
        else if (typeof exports.init === "function") __initFn = exports.init;
      })();
      JSON.stringify({ hasDecide: typeof __decideFn === "function", hasInit: typeof __initFn === "function" });
    \`;
  strategyScript = new vm.Script(wrapper, { filename: "strategy.js" });
  const load = runCapped((timeout) => strategyScript.runInContext(ctx, { timeout }), initTimeoutMs, initWallMs, "Loading the strategy");
  if (load.error !== undefined) throw new Error(load.error);
  const loaded = typeof load.value === "string" ? JSON.parse(load.value) : null;
  if (!loaded || !loaded.hasDecide) {
    parentPort.postMessage({
      type: "ready",
      ok: false,
      error: mode === "tactical-fog"
        ? "Tactical strategy must define decideSquad(state, memory) or decide(state, memory)."
        : "Strategy must define a function named decide(state, memory) or export { decide }."
    });
    process.exit(0);
  }
  hasInit = Boolean(loaded.hasInit);
  parentPort.postMessage({ type: "ready", ok: true, hasInit });
} catch (err) {
  parentPort.postMessage({
    type: "ready",
    ok: false,
    error: err && err.message ? String(err.message) : String(err)
  });
  process.exit(0);
}

parentPort.on("message", (msg) => {
  if (!msg || typeof msg !== "object") return;

  if (msg.type === "reset") {
    try {
      // Rebuild a fresh vm.Context per match/seat just like GenericMatchDriver so module-level state never leaks across seats.
      ctx = buildIsolatedRealm(msg.randomSeed || 0);
      const load = runCapped((timeout) => strategyScript.runInContext(ctx, { timeout }), initTimeoutMs, initWallMs, "Loading the strategy");
      if (load.error !== undefined) throw new Error(load.error);
      if (hasInit) {
        ctx.__argJson = JSON.stringify(msg.meta || {});
        const init = runCapped((timeout) => initScript.runInContext(ctx, { timeout }), initTimeoutMs, initWallMs, "init()");
        ctx.__argJson = "";
        if (init.error !== undefined) throw new Error(init.error);
      }
      parentPort.postMessage({ type: "reset_done", id: msg.id, ok: true });
    } catch (err) {
      ctx.__argJson = "";
      parentPort.postMessage({
        type: "reset_done",
        id: msg.id,
        ok: false,
        error: err && err.message ? String(err.message) : String(err)
      });
    }
    return;
  }

  if (msg.type === "tick") {
    // Like the match driver: serialize outside the measured window, then time parse + decide.
    ctx.__argJson = JSON.stringify(msg.state);
    const call = runCapped((timeout) => decideScript.runInContext(ctx, { timeout }), tickTimeoutMs, tickWallMs, "Decision");
    ctx.__argJson = "";
    const { elapsedMs, cpuMs } = call;
    if (call.error !== undefined) {
      parentPort.postMessage({ type: "action", id: msg.id, ok: false, elapsedMs, cpuMs, timedOut: call.timedOut, error: call.error });
      return;
    }
    try {
      const rawJson = call.value;

      if (typeof rawJson !== "string") {
        parentPort.postMessage({
          type: "action",
          id: msg.id,
          ok: false,
          elapsedMs,
          cpuMs,
          error: mode === "tactical-fog"
            ? "decideSquad(state, memory) must return a JSON-serializable squad action map."
            : "decide(state, memory) must return an object { drive, turn, fire }."
        });
        return;
      }

      const raw = JSON.parse(rawJson);

      if (mode === "tactical-fog") {
        parentPort.postMessage({ type: "action", id: msg.id, ok: true, elapsedMs, cpuMs, raw });
        return;
      }

      if (!raw || typeof raw !== "object") {
        parentPort.postMessage({
          type: "action",
          id: msg.id,
          ok: false,
          elapsedMs,
          cpuMs,
          error: "decide(state, memory) must return an object { drive, turn, fire }."
        });
        return;
      }

      const drive = raw.drive;
      const turn = raw.turn;
      const fire = raw.fire;

      if (typeof drive !== "number" || !Number.isFinite(drive)) {
        parentPort.postMessage({ type: "action", id: msg.id, ok: false, elapsedMs, cpuMs, error: "Action field 'drive' must be a finite number in [-1, 1]." });
        return;
      }
      if (typeof turn !== "number" || !Number.isFinite(turn)) {
        parentPort.postMessage({ type: "action", id: msg.id, ok: false, elapsedMs, cpuMs, error: "Action field 'turn' must be a finite number in [-1, 1]." });
        return;
      }
      if (typeof fire !== "boolean") {
        parentPort.postMessage({ type: "action", id: msg.id, ok: false, elapsedMs, cpuMs, error: "Action field 'fire' must be a boolean." });
        return;
      }

      parentPort.postMessage({
        type: "action",
        id: msg.id,
        ok: true,
        elapsedMs,
        cpuMs,
        action: {
          drive: Math.round(Math.max(-1, Math.min(1, drive)) * 10000) / 10000,
          turn: Math.round(Math.max(-1, Math.min(1, turn)) * 10000) / 10000,
          fire
        }
      });
    } catch (err) {
      parentPort.postMessage({
        type: "action",
        id: msg.id,
        ok: false,
        elapsedMs,
        cpuMs,
        error: err && err.message ? String(err.message) : String(err)
      });
    }
  }
});
`;
