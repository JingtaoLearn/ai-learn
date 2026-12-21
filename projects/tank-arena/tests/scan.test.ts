import { describe, expect, it } from "vitest";
import { forbiddenApis } from "../src/sandbox/validator.js";

describe("static security scan", () => {
  it("ignores names in comments but not after comment-like text in strings or regexes", () => {
    expect(forbiddenApis("// process each enemy\n/* eval( later */\nfunction decide() {}")).toEqual([]);
    expect(forbiddenApis('const url = "https://x"; process.exit();')).toContain("process global");
    expect(forbiddenApis("const r = /\\/\\//; process.exit();")).toContain("process global");
    expect(forbiddenApis("const t = `a // b`; globalThis.x = 1;")).toContain("globalThis escape");
  });

  it("decodes unicode escapes, so an escaped name still matches", () => {
    expect(forbiddenApis("const p = \\u0070rocess;")).toContain("process global");
    expect(forbiddenApis("\\u{67}lobalThis.y = 2;")).toContain("globalThis escape");
  });
});
