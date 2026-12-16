/**
 * Self-contained Worker thread source executed with `new Worker(WORKER_SOURCE, { eval: true })`.
 * Runs untrusted strategy code inside an isolated `node:vm` context with strict timeout enforcement.
 */
export const STRATEGY_WORKER_SOURCE = `
"use strict";
const { parentPort, workerData } = require("node:worker_threads");
const vm = require("node:vm");

const { code, tickTimeoutMs = 25, initTimeoutMs = 80 } = workerData;

function buildSandbox() {
  const sandbox = Object.create(null);
  sandbox.Math = Math;
  sandbox.Number = Number;
  sandbox.String = String;
  sandbox.Boolean = Boolean;
  sandbox.Array = Array;
  sandbox.Object = Object;
  sandbox.Map = Map;
  sandbox.Set = Set;
  sandbox.JSON = JSON;
  sandbox.isFinite = isFinite;
  sandbox.isNaN = isNaN;
  sandbox.parseInt = parseInt;
  sandbox.parseFloat = parseFloat;
  sandbox.Infinity = Infinity;
  sandbox.NaN = NaN;
  sandbox.undefined = undefined;
  sandbox.Error = Error;
  sandbox.TypeError = TypeError;
  sandbox.RangeError = RangeError;
  // Intentionally omit process, require, global, globalThis, Function, fetch, timers, Buffer.
  return vm.createContext(sandbox, {
    codeGeneration: { strings: false, wasm: false }
  });
}

let ctx;
let decideFn = null;
let initFn = null;
let memory = Object.create(null);

try {
  ctx = buildSandbox();
  const wrapper = \`
    "use strict";
    let __decide = null;
    let __init = null;
    const exports = {};
    const module = { exports };
    \${code}
    if (typeof decide === "function") __decide = decide;
    else if (typeof module.exports === "function") __decide = module.exports;
    else if (module.exports && typeof module.exports.decide === "function") __decide = module.exports.decide;
    else if (typeof exports.decide === "function") __decide = exports.decide;

    if (typeof init === "function") __init = init;
    else if (module.exports && typeof module.exports.init === "function") __init = module.exports.init;
    else if (typeof exports.init === "function") __init = exports.init;

    ({ decide: __decide, init: __init });
  \`;
  const script = new vm.Script(wrapper, { filename: "strategy.js" });
  const loaded = script.runInContext(ctx, { timeout: initTimeoutMs });
  if (!loaded || typeof loaded.decide !== "function") {
    parentPort.postMessage({
      type: "ready",
      ok: false,
      error: "Strategy must define a function named decide(state, memory) or export { decide }."
    });
    process.exit(0);
  }
  decideFn = loaded.decide;
  initFn = typeof loaded.init === "function" ? loaded.init : null;
  parentPort.postMessage({ type: "ready", ok: true, hasInit: Boolean(initFn) });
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
    memory = Object.create(null);
    if (initFn) {
      try {
        ctx.__meta = msg.meta || {};
        ctx.__mem = memory;
        ctx.__initFn = initFn;
        vm.runInContext("__initFn(__meta, __mem)", ctx, { timeout: initTimeoutMs });
      } catch (err) {
        parentPort.postMessage({
          type: "reset_done",
          id: msg.id,
          ok: false,
          error: err && err.message ? String(err.message) : String(err)
        });
        return;
      }
    }
    parentPort.postMessage({ type: "reset_done", id: msg.id, ok: true });
    return;
  }

  if (msg.type === "tick") {
    const t0 = performance.now();
    try {
      ctx.__state = msg.state;
      ctx.__mem = memory;
      ctx.__decideFn = decideFn;
      const raw = vm.runInContext("__decideFn(__state, __mem)", ctx, { timeout: tickTimeoutMs });
      const elapsedMs = performance.now() - t0;

      if (!raw || typeof raw !== "object") {
        parentPort.postMessage({
          type: "action",
          id: msg.id,
          ok: false,
          elapsedMs,
          error: "decide(state, memory) must return an object { drive, turn, fire }."
        });
        return;
      }

      const drive = raw.drive;
      const turn = raw.turn;
      const fire = raw.fire;

      if (typeof drive !== "number" || !Number.isFinite(drive)) {
        parentPort.postMessage({
          type: "action",
          id: msg.id,
          ok: false,
          elapsedMs,
          error: "Action field 'drive' must be a finite number in [-1, 1]."
        });
        return;
      }
      if (typeof turn !== "number" || !Number.isFinite(turn)) {
        parentPort.postMessage({
          type: "action",
          id: msg.id,
          ok: false,
          elapsedMs,
          error: "Action field 'turn' must be a finite number in [-1, 1]."
        });
        return;
      }
      if (typeof fire !== "boolean") {
        parentPort.postMessage({
          type: "action",
          id: msg.id,
          ok: false,
          elapsedMs,
          error: "Action field 'fire' must be a boolean."
        });
        return;
      }

      parentPort.postMessage({
        type: "action",
        id: msg.id,
        ok: true,
        elapsedMs,
        action: {
          drive: Math.max(-1, Math.min(1, drive)),
          turn: Math.max(-1, Math.min(1, turn)),
          fire
        }
      });
    } catch (err) {
      const elapsedMs = performance.now() - t0;
      parentPort.postMessage({
        type: "action",
        id: msg.id,
        ok: false,
        elapsedMs,
        error: err && err.message ? String(err.message) : String(err)
      });
    }
  }
});
`;
