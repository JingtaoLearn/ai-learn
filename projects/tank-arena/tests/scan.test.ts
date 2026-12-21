import { describe, expect, it } from "vitest";
import { forbiddenApis } from "../src/sandbox/validator.js";

describe("static security scan", () => {
  it("ignores names in comments but not after comment-like text in strings or regexes", () => {
    expect(forbiddenApis("// process each enemy\n/* eval( later */\nfunction decide() {}")).toEqual([]);
    expect(forbiddenApis('const url = "https://x"; process.exit();')).toContain("process global");
    expect(forbiddenApis("const r = /\\/\\//; process.exit();")).toContain("process global");
    expect(forbiddenApis("const t = `a // b`; globalThis.x = 1;")).toContain("globalThis escape");
  });

  it("decodes unicode escapes, so an escaped name still matches and an escaped quote stays string text", () => {
    expect(forbiddenApis("const p = \\u0070rocess;")).toContain("process global");
    expect(forbiddenApis("\\u{67}lobalThis.y = 2;")).toContain("globalThis escape");
    expect(forbiddenApis('const s = "a\\u0022 // b"; process.exit();')).toContain("process global");
  });

  it("reads regex literals, so quotes and comment marks in them neither hide code nor expose a comment", () => {
    expect(forbiddenApis('const isQuote = /"/; // process each tank\nfunction decide() {}')).toEqual([]);
    expect(forbiddenApis(`const re = /'/; const s = "it's // ok"; eval("x");`)).toContain("eval(...)");
    expect(forbiddenApis("const r = /[/*]/; process.exit();")).toContain("process global");
    expect(forbiddenApis("if (ok) return /[//]/.test(s) && process;")).toContain("process global");
    // Division is not a regex literal.
    expect(forbiddenApis("const half = total / 2; // process later\nconst q = a / b; /* eval( */")).toEqual([]);
  });
});
