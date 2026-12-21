import { types } from "node:util";
import vm from "node:vm";

/**
 * Runs one strategy in a sandbox of its own. On the server each seat runs it in a process of its own; the reference
 * play.mjs runs it in the calling thread. Only `node:` imports and erasable TypeScript, so Node can run it from source.
 */

/** Cap for the sandbox's own setup scripts: a guard against hangs, not a strategy budget, so it must survive a saturated host. */
export const HARNESS_TIMEOUT_MS = 1_000;

/**
 * Serialized bytes one decision may return. Actions take under 1 KiB; 64 KiB, the size limit of a strategy's whole
 * source, keeps any extra fields valid while bounding what the host parses per decision to a fraction of a millisecond.
 */
export const MAX_DECISION_OUTPUT_BYTES = 64 * 1024;

export const OUTPUT_TOO_LARGE = `Strategy output exceeds ${MAX_DECISION_OUTPUT_BYTES} bytes.`;

/** ArrayBuffer contents a strategy may hold after any call in a server seat; beyond it the seat is disqualified. */
export const MAX_OUTSIDE_HEAP_BYTES = 64 * 1024 * 1024;

const MAX_REASON_CHARS = 500;
const MAX_SCRIPT_CACHE = 64;

/** Wall-clock time a call judged on CPU may run before it is stopped: far beyond any call under its cap, even when starved. */
export function wallLimitMs(capMs: number): number {
  return Math.max(5 * capMs, 2_000);
}

type CpuUsage = () => { user: number; system: number };
const proc = process as unknown as { threadCpuUsage?: CpuUsage };

/** This thread's CPU time in µs, or null where Node has no `process.threadCpuUsage`. */
export function threadCpuUs(): number | null {
  const read = proc.threadCpuUsage;
  if (typeof read !== "function") return null;
  // Linux adds a running thread's CPU time only at scheduler ticks (4 ms at HZ=250); a process-wide read adds it now.
  process.cpuUsage();
  const u = read();
  return u.user + u.system;
}

function ownString(o: object, key: string): string | undefined {
  const d = Object.getOwnPropertyDescriptor(o, key);
  return d && "value" in d && typeof d.value === "string" ? d.value : undefined;
}

/** Describes a value thrown out of a realm without running realm code: no toString, getters or proxy traps. */
export function describeThrown(err: unknown): { message: string; timedOut: boolean } {
  let text: string;
  let timedOut = false;
  if (err === null || (typeof err !== "object" && typeof err !== "function")) {
    text = String(err);
  } else if (types.isProxy(err) || !types.isNativeError(err)) {
    text = "Strategy threw a non-Error value.";
  } else {
    const message = ownString(err, "message") ?? "";
    let name: string | undefined;
    let hostError = false;
    for (let o: object | null = err, depth = 0; o && depth < 8 && !types.isProxy(o); depth++) {
      if (o === Error.prototype) hostError = true;
      name ??= ownString(o, "name");
      o = Object.getPrototypeOf(o);
    }
    name ??= "Error";
    // Host errors read as their message; realm errors as Error.prototype.toString formats them.
    text = hostError || !name ? message : !message ? name : `${name}: ${message}`;
    timedOut = ownString(err, "code") === "ERR_SCRIPT_EXECUTION_TIMEOUT";
  }
  return { message: (text || "Strategy threw an empty error.").slice(0, MAX_REASON_CHARS), timedOut };
}

export interface CappedCall {
  value?: unknown;
  /** Normalized thread CPU, or wall-clock where the platform has no thread clock. */
  cpuMs: number;
  wallMs: number;
  error?: string;
  timedOut?: boolean;
}

/**
 * Runs one strategy call under `capMs`. With thread-CPU caps (`onCpu`) the call may run on until the wall-clock limit
 * and then faults only if its normalized CPU exceeded the cap, so preemption on a busy host does not count. Otherwise
 * the cap is the call's wall-clock vm timeout.
 */
export function cappedCall(
  run: (timeoutMs: number) => unknown,
  capMs: number,
  cpuScale: number,
  label: string,
  onCpu: boolean,
  clock: () => number | null = threadCpuUs
): CappedCall {
  const timeoutMs = onCpu ? wallLimitMs(capMs) : capMs;
  const cpuStartUs = clock();
  const wallStart = performance.now();
  let value: unknown;
  let error: string | undefined;
  let timedOut = false;
  try {
    value = run(timeoutMs);
  } catch (err) {
    ({ message: error, timedOut } = describeThrown(err));
  }
  const cpuEndUs = clock();
  const wallMs = Math.max(0, performance.now() - wallStart);
  const rawMs = cpuStartUs !== null && cpuEndUs !== null ? Math.max(0, (cpuEndUs - cpuStartUs) / 1000) : wallMs;
  const cpuMs = rawMs * cpuScale;
  if (onCpu && (timedOut || cpuMs > capMs)) {
    const why = timedOut
      ? `still running after ${timeoutMs} ms of wall-clock time`
      : `${Math.round(cpuMs)} ms of normalized CPU is over the ${capMs} ms hard cap`;
    return { cpuMs, wallMs, error: `${label} timed out: ${why}.`, timedOut: true };
  }
  return { value, cpuMs, wallMs, error, timedOut };
}

const realmPreludes = new Map<string, vm.Script>();

function realmPrelude(randomSource: string): vm.Script {
  let script = realmPreludes.get(randomSource);
  if (!script) {
    script = new vm.Script(
      `"use strict";
       // Its callbacks would run on the host event loop, outside any timed call.
       delete globalThis.FinalizationRegistry;
       // Blocking without CPU would dodge both thinking latency and the CPU budget.
       delete Atomics.wait;
       delete Atomics.waitAsync;
       // Its memories escape every memory bound a seat has, and compiling modules is off anyway.
       delete globalThis.WebAssembly;
       ${randomSource}
       const __mem = Object.create(null);
       let __decideFn = null;
       let __initFn = null;
       let __staticData = Object.create(null);
       const __isArray = Array.isArray;
       let __outputChars = 0;
       let __outputRoot = true;
       function __setup(setupJson) {
         const setup = JSON.parse(setupJson);
         __staticData = setup.staticData;
         __seedRandom(setup.randomSeed);
       }
       function __invokeInit(metaJson) {
         if (typeof __initFn === "function") {
           __initFn(JSON.parse(metaJson), __mem);
         }
       }
       // Stops serializing an oversized result early. It counts no more characters than each value adds to the JSON,
       // so it stops only output over the cap; the host checks the exact size of the rest.
       function __capOutput(key, value) {
         const type = typeof value;
         if (type === "undefined" || type === "function" || type === "symbol") return value;
         if (__outputRoot) __outputRoot = false;
         else if (!__isArray(this)) __outputChars += key.length + 3;
         __outputChars += type === "string" ? value.length + 2 : type === "object" && value !== null ? 2 : 1;
         if (__outputChars > ${MAX_DECISION_OUTPUT_BYTES}) throw new RangeError(${JSON.stringify(OUTPUT_TOO_LARGE)});
         return value;
       }
       function __invokeDecide(dynJson) {
         const state = JSON.parse(dynJson);
         for (const k in __staticData) {
           if (!(k in state)) state[k] = __staticData[k];
         }
         const res = __decideFn(state, __mem);
         __outputChars = 0;
         __outputRoot = true;
         return JSON.stringify(res, __capOutput);
       }`,
      { filename: "driver-realm.js" }
    );
    realmPreludes.set(randomSource, script);
  }
  return script;
}

const SETUP_SCRIPT = new vm.Script("__setup(__argJson)", { filename: "driver-setup.js" });
const INVOKE_INIT_SCRIPT = new vm.Script("__invokeInit(__argJson)", { filename: "driver-init.js" });
const INVOKE_DECIDE_SCRIPT = new vm.Script("__invokeDecide(__argJson)", { filename: "driver-tick.js" });

// Decorating a thrown error's stack would run the strategy's name and message getters after the timeout ends.
const NO_DISPLAY_HARNESS = { timeout: HARNESS_TIMEOUT_MS, displayErrors: false };

/** `__argJson` is a locked data property, so this assignment never runs strategy code. */
function setArg(ctx: vm.Context, json: string): void {
  ctx.__argJson = json;
}

/**
 * Creates a strictly isolated VM Realm with ZERO host-realm object references and static arena/rules (`staticJson`)
 * merged inside the sandbox on each tick. `randomSource` defines `__seedRandom` (`REALM_RANDOM_SOURCE` in
 * `src/engine/prng.ts`); its `Math.random` then draws the stream `randomSeed` fixes.
 */
export function createRealm(randomSource: string, staticJson: string, randomSeed: number): vm.Context {
  // afterEvaluate drains promise jobs inside each timed call, not later on the host's queue.
  const ctx = vm.createContext(Object.create(null), {
    codeGeneration: { strings: false, wasm: false },
    microtaskMode: "afterEvaluate"
  });
  // Non-configurable, so strategy code cannot redefine it as an accessor.
  Object.defineProperty(ctx, "__argJson", { value: "", writable: true });
  realmPrelude(randomSource).runInContext(ctx, NO_DISPLAY_HARNESS);
  setArg(ctx, `{"staticData":${staticJson},"randomSeed":${randomSeed >>> 0}}`);
  try {
    SETUP_SCRIPT.runInContext(ctx, NO_DISPLAY_HARNESS);
  } finally {
    setArg(ctx, "");
  }
  return ctx;
}

const scriptCache = new Map<string, { code: string; script: vm.Script }>();

/** The strategy wrapped to register its entry points; compiled once per code and variant in this thread. */
function compileStrategy(code: string, key: string, variant: string): vm.Script {
  const tactical = variant === "tactical-fog";
  const cacheKey = `${tactical ? "tac" : "cls"}:${key}`;
  const cached = scriptCache.get(cacheKey);
  if (cached && cached.code === code) {
    scriptCache.delete(cacheKey);
    scriptCache.set(cacheKey, cached);
    return cached.script;
  }
  const decideEntry = tactical
    ? `if (typeof decideSquad === "function") __decideFn = decideSquad;
      else if (typeof decide === "function") __decideFn = decide;
      else if (typeof module.exports === "function") __decideFn = module.exports;
      else if (module.exports && typeof module.exports.decideSquad === "function") __decideFn = module.exports.decideSquad;
      else if (module.exports && typeof module.exports.decide === "function") __decideFn = module.exports.decide;
      else if (typeof exports.decideSquad === "function") __decideFn = exports.decideSquad;
      else if (typeof exports.decide === "function") __decideFn = exports.decide;`
    : `if (typeof decide === "function") __decideFn = decide;
      else if (typeof module.exports === "function") __decideFn = module.exports;
      else if (module.exports && typeof module.exports.decide === "function") __decideFn = module.exports.decide;
      else if (typeof exports.decide === "function") __decideFn = exports.decide;`;
  const wrapper = `
    "use strict";
    (() => {
      const exports = {};
      const module = { exports };
      ${code}
      ${decideEntry}

      if (typeof init === "function") __initFn = init;
      else if (module.exports && typeof module.exports.init === "function") __initFn = module.exports.init;
      else if (typeof exports.init === "function") __initFn = exports.init;
    })();
    JSON.stringify({ hasDecide: typeof __decideFn === "function", hasInit: typeof __initFn === "function" });
  `;
  const script = new vm.Script(wrapper, { filename: `${tactical ? "tactical" : "strategy"}-${key.slice(0, 8)}.js` });
  scriptCache.set(cacheKey, { code, script });
  if (scriptCache.size > MAX_SCRIPT_CACHE) {
    const oldest = scriptCache.keys().next().value;
    if (oldest !== undefined) scriptCache.delete(oldest);
  }
  return script;
}

export interface SeatBootSpec {
  code: string;
  /** Compile cache key: the code hash, or the strategy ID. */
  key: string;
  variant: string;
  /** Defines the sandbox's `__seedRandom`: `REALM_RANDOM_SOURCE` in `src/engine/prng.ts`. */
  randomSource: string;
  /** JSON of the static arena and rules merged into every state. */
  staticJson: string;
  randomSeed: number;
  /** JSON of `init`'s meta, or null to load without running `init`. */
  metaJson: string | null;
  initCapMs: number;
  decideCapMs: number;
  cpuScale: number;
  /** Judge the caps on normalized thread CPU (`threadCpuCaps()`), else as wall-clock vm timeouts. */
  threadCpu: boolean;
}

export type SeatBootResult =
  | { ok: true; hasInit: boolean }
  | { ok: false; stage: "load" | "init"; error: string; missingEntry?: boolean; hasInit?: boolean; lost?: boolean };

export interface SeatDecision {
  /** The result as JSON, at most `MAX_DECISION_OUTPUT_BYTES`; absent when the strategy returned no string. */
  json?: string;
  cpuMs: number;
  wallMs: number;
  error?: string;
  timedOut?: boolean;
  /** Why the seat's process is gone (out of memory, crashed or unresponsive); the seat cannot play on. */
  lost?: string;
}

/** What a match asks of a seat: a fresh sandbox with the strategy loaded, or one decision. */
export type SeatRequest = { op: "boot"; spec: SeatBootSpec } | { op: "decide"; json: string };
export type SeatReply = SeatBootResult | SeatDecision;

/** One strategy, in a fresh sandbox per boot and reached only through JSON strings. */
export class StrategySeat {
  private ctx: vm.Context | null = null;
  private capMs = 0;
  private cpuScale = 1;
  private threadCpu = false;
  private readonly clock: () => number | null;

  constructor(clock: () => number | null = threadCpuUs) {
    this.clock = clock;
  }

  handle(req: SeatRequest): SeatReply {
    return req.op === "boot" ? this.boot(req.spec) : this.decide(req.json);
  }

  /** A fresh sandbox that loads the strategy and runs its `init`, each under `initCapMs`. */
  boot(spec: SeatBootSpec): SeatBootResult {
    this.ctx = null;
    this.capMs = spec.decideCapMs;
    this.cpuScale = spec.cpuScale;
    this.threadCpu = spec.threadCpu;
    let ctx: vm.Context;
    let loaded: { hasDecide?: unknown; hasInit?: unknown } | null;
    try {
      const script = compileStrategy(spec.code, spec.key, spec.variant);
      ctx = createRealm(spec.randomSource, spec.staticJson, spec.randomSeed);
      const load = cappedCall(
        (timeout) => script.runInContext(ctx, { timeout, displayErrors: false }), spec.initCapMs, spec.cpuScale, "Loading the strategy", spec.threadCpu, this.clock
      );
      if (load.error !== undefined) return { ok: false, stage: "load", error: load.error };
      loaded = typeof load.value === "string" ? JSON.parse(load.value) : null;
    } catch (err) {
      return { ok: false, stage: "load", error: describeThrown(err).message };
    }
    if (!loaded?.hasDecide) return { ok: false, stage: "load", error: "", missingEntry: true };
    const hasInit = Boolean(loaded.hasInit);
    if (hasInit && spec.metaJson !== null) {
      setArg(ctx, spec.metaJson);
      let init: CappedCall;
      try {
        init = cappedCall(
          (timeout) => INVOKE_INIT_SCRIPT.runInContext(ctx, { timeout, displayErrors: false }), spec.initCapMs, spec.cpuScale, "init()", spec.threadCpu, this.clock
        );
      } finally {
        setArg(ctx, "");
      }
      if (init.error !== undefined) return { ok: false, stage: "init", error: init.error, hasInit };
    }
    this.ctx = ctx;
    return { ok: true, hasInit };
  }

  /** One decision; only a returned string within `MAX_DECISION_OUTPUT_BYTES` comes back. */
  decide(stateJson: string): SeatDecision {
    const ctx = this.ctx;
    if (!ctx) return { cpuMs: 0, wallMs: 0, error: "Strategy is not loaded." };
    setArg(ctx, stateJson);
    let call: CappedCall;
    try {
      call = cappedCall(
        (timeout) => INVOKE_DECIDE_SCRIPT.runInContext(ctx, { timeout, displayErrors: false }), this.capMs, this.cpuScale, "Decision", this.threadCpu, this.clock
      );
    } finally {
      setArg(ctx, "");
    }
    const { value, cpuMs, wallMs, error, timedOut } = call;
    if (error !== undefined) return { cpuMs, wallMs, error, timedOut };
    if (typeof value !== "string") return { cpuMs, wallMs };
    if (value.length > MAX_DECISION_OUTPUT_BYTES || Buffer.byteLength(value, "utf8") > MAX_DECISION_OUTPUT_BYTES) {
      return { cpuMs, wallMs, error: OUTPUT_TOO_LARGE };
    }
    return { json: value, cpuMs, wallMs };
  }
}
