import vm from "node:vm";

/**
 * Creates a strictly isolated `node:vm` Realm with ZERO host-realm object references.
 * - `vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } })`
 *   provides the sandbox with its own native ES2022 builtins (Math, Object, Array, Map, Set, JSON,
 *   Number, String, Error, etc.) isolated from the host Realm.
 * - Because NO host objects are ever assigned into the context (all inputs cross the boundary as
 *   JSON strings parsed inside the sandbox, and outputs return as JSON strings parsed on the host),
 *   neither `constructor.constructor` RCE nor host `Object.prototype` pollution is possible.
 */
export function createIsolatedRealm(): vm.Context {
  const ctx = vm.createContext(Object.create(null), {
    codeGeneration: { strings: false, wasm: false }
  });
  vm.runInContext(
    `"use strict";
     const __mem = Object.create(null);
     let __decideFn = null;
     let __initFn = null;
     function __invokeInit(metaJson) {
       if (typeof __initFn === "function") {
         __initFn(JSON.parse(metaJson), __mem);
       }
     }
     function __invokeDecide(stateJson) {
       const res = __decideFn(JSON.parse(stateJson), __mem);
       return JSON.stringify(res);
     }`,
    ctx,
    { timeout: 50 }
  );
  return ctx;
}

export const INVOKE_INIT_SCRIPT = new vm.Script("__invokeInit(__argJson)", {
  filename: "realm-init.js"
});

export const INVOKE_DECIDE_SCRIPT = new vm.Script("__invokeDecide(__argJson)", {
  filename: "realm-tick.js"
});

export function runInitInRealm(ctx: vm.Context, meta: unknown, timeoutMs: number): void {
  ctx.__argJson = JSON.stringify(meta);
  try {
    INVOKE_INIT_SCRIPT.runInContext(ctx, { timeout: timeoutMs });
  } finally {
    ctx.__argJson = "";
  }
}

export function runDecideInRealm(ctx: vm.Context, stateJson: string, timeoutMs: number): unknown {
  ctx.__argJson = stateJson;
  let outJson: unknown;
  try {
    outJson = INVOKE_DECIDE_SCRIPT.runInContext(ctx, { timeout: timeoutMs });
  } finally {
    ctx.__argJson = "";
  }
  if (typeof outJson !== "string") return undefined;
  return JSON.parse(outJson);
}
