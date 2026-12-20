#!/usr/bin/env node
// Builds the per-variant engine reference served at /games/:variant/reference: <out>/<variant>/ and <out>/<variant>.json.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import esbuild from "esbuild";
import ts from "typescript";
import { readme } from "./readme.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const TSCONFIG = path.join(ROOT, "tsconfig.json");

const COMMON = [
  "src/engine/prng.ts",
  "src/engine/maze.ts",
  "src/engine/physics.ts",
  "src/sandbox/cpuCalibration.ts",
  "src/sandbox/genericDriver.ts",
  "src/server/rating.ts",
  "src/server/scoring.ts"
];

export const VARIANTS = {
  classic: {
    sources: [...COMMON, "src/sandbox/inProcessRunner.ts"],
    runner: ["./sandbox/inProcessRunner.js", "executeMatchInProcess"],
    rules: "DEFAULT_RULES"
  },
  "tactical-fog": {
    sources: [...COMMON, "src/engine/tacticalFog.ts", "src/sandbox/tacticalMatch.ts"],
    runner: ["./sandbox/tacticalMatch.js", "executeTacticalMatchInProcess"],
    rules: "TACTICAL_RULES"
  }
};

// LF everywhere so a Windows checkout builds the same bundle and hash as Linux.
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");
const parse = (name, text) => ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
const typeRefs = (node, out = new Set()) => {
  if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)) out.add(node.typeName.text);
  if (ts.isExpressionWithTypeArguments(node) && ts.isIdentifier(node.expression)) out.add(node.expression.text);
  // A truthy return would stop forEachChild early.
  ts.forEachChild(node, (child) => void typeRefs(child, out));
  return out;
};

function importedTypes(text) {
  const names = new Set();
  for (const st of parse("x.ts", text).statements) {
    if (!ts.isImportDeclaration(st) || !st.moduleSpecifier.text.endsWith("shared/types.js")) continue;
    for (const el of st.importClause?.namedBindings?.elements ?? []) names.add((el.propertyName ?? el.name).text);
  }
  return names;
}

function sharedTypes() {
  const sf = parse("types.ts", read("src/shared/types.ts"));
  const decls = new Map();
  for (const st of sf.statements) {
    if (ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st)) decls.set(st.name.text, st);
  }
  return { sf, decls };
}

/** The declarations of src/shared/types.ts that the roots reach, verbatim and in file order. */
function typesSubset({ sf, decls }, roots) {
  const keep = new Set();
  const visit = (name) => {
    if (keep.has(name) || !decls.has(name)) return;
    keep.add(name);
    typeRefs(decls.get(name)).forEach(visit);
  };
  roots.forEach(visit);
  const body = sf.statements
    .filter((st) => keep.has(st.name?.text))
    .map((st) => st.getFullText(sf).replace(/^\n+/, ""))
    .join("\n\n");
  return `// Strategy-facing declarations copied from the server's src/shared/types.ts.\n\n${body}\n`;
}

function tournamentPlan({ decls }) {
  const sf = parse("compute.ts", read("src/server/compute.ts"));
  const fn = sf.statements.find((st) => ts.isFunctionDeclaration(st) && st.name?.text === "buildTournamentPlan");
  if (!fn) throw new Error("buildTournamentPlan not found in src/server/compute.ts");
  const types = [...typeRefs(fn)].filter((name) => decls.has(name)).sort();
  return `// buildTournamentPlan copied from the server's src/server/compute.ts.\n` +
    `import type { ${types.join(", ")} } from "../shared/types.js";\n\n${fn.getFullText(sf).replace(/^\n+/, "")}\n`;
}

async function loadStrategyLimits() {
  const { outputFiles } = await esbuild.build({
    stdin: { contents: `export { strategyLimits } from "./src/builtins/prompts.ts";`, resolveDir: ROOT, loader: "ts" },
    bundle: true, platform: "node", format: "esm", write: false, logLevel: "silent", tsconfig: TSCONFIG
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tank-limits-"));
  try {
    const file = path.join(dir, "limits.mjs");
    fs.writeFileSync(file, outputFiles[0].text);
    return (await import(pathToFileURL(file).href)).strategyLimits;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function listFiles(dir, prefix = "") {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((ent) => ent.isDirectory()
    ? listFiles(path.join(dir, ent.name), `${prefix}${ent.name}/`)
    : [`${prefix}${ent.name}`]);
}

/** The served manifest; the hash covers exactly the serialized files array. */
export function manifestOf(variant, dir) {
  const files = listFiles(dir).sort().map((p) => ({ path: p, content: fs.readFileSync(path.join(dir, p), "utf8") }));
  const hash = crypto.createHash("sha256").update(JSON.stringify(files)).digest("hex");
  return { variant, hash, files };
}

async function buildVariant(variant, outDir, strategyLimits) {
  const spec = VARIANTS[variant];
  const dir = path.join(outDir, variant);
  fs.rmSync(dir, { recursive: true, force: true });

  const types = sharedTypes();
  const sources = new Map(spec.sources.map((rel) => [rel, read(rel)]));
  sources.set("src/server/tournamentPlan.ts", tournamentPlan(types));
  const roots = new Set([...sources.values()].flatMap((text) => [...importedTypes(text)]));
  sources.set("src/shared/types.ts", typesSubset(types, roots));
  const modules = [...sources.keys()].filter((rel) => rel !== "src/shared/types.ts").sort();
  sources.set("src/index.ts", [
    "// Everything engine.mjs exports; runMatch runs one match exactly as the server's match worker does.",
    ...modules.map((rel) => `export * from "./${rel.slice(4, -3)}.js";`),
    `export { ${spec.runner[1]} as runMatch } from "${spec.runner[0]}";`,
    `export { ${spec.rules} as RULES } from "./engine/${spec.rules === "DEFAULT_RULES" ? "physics" : "tacticalFog"}.js";`,
    `export const VARIANT = "${variant}";`,
    ""
  ].join("\n"));

  for (const [rel, text] of sources) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  const { outputFiles } = await esbuild.build({
    entryPoints: [path.join(dir, "src/index.ts")],
    absWorkingDir: dir,
    bundle: true, platform: "node", format: "esm", target: "node22", write: false,
    legalComments: "none", logLevel: "silent", tsconfig: TSCONFIG,
    banner: { js: "// Generated by esbuild from ./src (see README.md); do not edit." }
  });
  fs.writeFileSync(path.join(dir, "engine.mjs"), outputFiles[0].text.replace(/\r\n/g, "\n"));
  fs.writeFileSync(path.join(dir, "limits.json"), `${JSON.stringify(strategyLimits(variant), null, 2)}\n`);
  fs.writeFileSync(path.join(dir, "play.mjs"), fs.readFileSync(path.join(HERE, "play.mjs"), "utf8").replace(/\r\n/g, "\n"));
  fs.writeFileSync(path.join(dir, "README.md"), readme(variant));

  const manifest = manifestOf(variant, dir);
  fs.writeFileSync(path.join(outDir, `${variant}.json`), JSON.stringify(manifest));
  return manifest;
}

export async function buildReference(outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const strategyLimits = await loadStrategyLimits();
  const built = [];
  for (const variant of Object.keys(VARIANTS)) built.push(await buildVariant(variant, outDir, strategyLimits));
  return built;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const outDir = path.resolve(process.argv[2] ?? path.join(ROOT, "dist/reference"));
  for (const { variant, hash, files } of await buildReference(outDir)) {
    const bytes = files.reduce((sum, f) => sum + Buffer.byteLength(f.content), 0);
    console.log(`reference ${variant}: ${files.length} files, ${(bytes / 1024).toFixed(1)} KiB, sha256 ${hash.slice(0, 12)}`);
  }
}
