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

const { code, mode = "classic", tickTimeoutMs = 25, initTimeoutMs, threadCpu = false, cpuScale = 1 } = workerData;

// Guards the harness setup against hangs; not a strategy budget, so it must survive a saturated host.
const HARNESS_TIMEOUT_MS = 1000;

const readCpuUs = threadCpu && typeof process.threadCpuUsage === "function"
  ? () => { const u = process.threadCpuUsage(); return u.user + u.system; }
  : null;

// Same realm hardening as genericDriver.createDriverRealm, so validation sees the match environment.
function buildIsolatedRealm() {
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
  return ctx;
}

const initScript = new vm.Script("__invokeInit(__argJson)", { filename: "worker-init.js" });
const decideScript = new vm.Script("__invokeDecide(__argJson)", { filename: "worker-tick.js" });

let ctx;
let strategyScript;
let hasInit = false;

try {
  ctx = buildIsolatedRealm();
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
  const rawLoaded = strategyScript.runInContext(ctx, { timeout: initTimeoutMs });
  const loaded = typeof rawLoaded === "string" ? JSON.parse(rawLoaded) : null;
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
      ctx = buildIsolatedRealm();
      strategyScript.runInContext(ctx, { timeout: initTimeoutMs });
      if (hasInit) {
        ctx.__argJson = JSON.stringify(msg.meta || {});
        initScript.runInContext(ctx, { timeout: initTimeoutMs });
        ctx.__argJson = "";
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
    const t0 = performance.now();
    const c0 = readCpuUs ? readCpuUs() : 0;
    try {
      const rawJson = decideScript.runInContext(ctx, { timeout: tickTimeoutMs });
      ctx.__argJson = "";
      const elapsedMs = performance.now() - t0;
      const cpuMs = (readCpuUs ? (readCpuUs() - c0) / 1000 : elapsedMs) * cpuScale;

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
      ctx.__argJson = "";
      const elapsedMs = performance.now() - t0;
      const message = err && err.message ? String(err.message) : String(err);
      parentPort.postMessage({
        type: "action",
        id: msg.id,
        ok: false,
        elapsedMs,
        timedOut: message.includes("timed out"),
        error: message
      });
    }
  }
});
`;
