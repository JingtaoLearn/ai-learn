// Builds the eval skills that Auto Eval mounts for chosen competitors: eval-skills/<variant>/<id>/ -> <out>/<id>.json.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { hiddenTermIn, VARIANTS } from "../reference/build.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");

// The ai-sandbox mount rule; the id is also the skill's folder inside the sandbox.
export const SKILL_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
export const MAX_DESCRIPTION_CHARS = 1024;
const SAFE_PATH_RE = /^[\w-][\w.-]*(?:\/[\w-][\w.-]*)*$/;
const MARKER_RE = /<!-- ai-sandbox-skill-read: ([^\s]+) -->/g;

/** `key: value` lines of SKILL.md's YAML frontmatter, and where its body starts. */
function frontmatter(text, where) {
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(text);
  if (!match) throw new Error(`${where} needs YAML frontmatter between --- lines.`);
  const fields = {};
  for (const line of match[1].split("\n")) {
    const kv = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
    if (!kv) continue;
    let value = kv[2].trim();
    if (/^[|>]/.test(value)) throw new Error(`${where}: write ${kv[1]} on one line.`);
    if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1);
    fields[kv[1]] = value;
  }
  return { fields, bodyStart: match[0].length };
}

function listFiles(dir, prefix = "") {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((ent) => {
    const rel = `${prefix}${ent.name}`;
    if (ent.isDirectory()) return listFiles(path.join(dir, ent.name), `${rel}/`);
    if (!ent.isFile()) throw new Error(`${rel} is neither a file nor a folder.`);
    return [rel];
  });
}

/** One skill's manifest; throws on the first check it fails. */
export function skillManifest(variant, dir) {
  const id = path.basename(dir);
  const where = `${variant}/${id}`;
  if (!SKILL_ID_RE.test(id)) throw new Error(`${where}: the folder name is not a valid skill name.`);
  const paths = listFiles(dir).sort();
  for (const rel of paths) {
    if (!SAFE_PATH_RE.test(rel)) throw new Error(`${where}/${rel}: unsafe path.`);
  }
  if (!paths.includes("SKILL.md")) throw new Error(`${where} has no SKILL.md.`);
  // LF everywhere so a Windows checkout builds the same hash as Linux.
  const files = paths.map((rel) => ({ path: rel, content: fs.readFileSync(path.join(dir, rel), "utf8").replace(/\r\n/g, "\n") }));

  const skill = files.find((f) => f.path === "SKILL.md").content;
  const { fields, bodyStart } = frontmatter(skill, `${where}/SKILL.md`);
  if (fields.name !== id) throw new Error(`${where}/SKILL.md: name ${JSON.stringify(fields.name)} must equal its folder name.`);
  const description = fields.description ?? "";
  if (!description) throw new Error(`${where}/SKILL.md has no description.`);
  if (description.length > MAX_DESCRIPTION_CHARS) {
    throw new Error(`${where}/SKILL.md: the description has ${description.length} characters; the limit is ${MAX_DESCRIPTION_CHARS}.`);
  }

  for (const { path: rel, content } of files) {
    const term = hiddenTermIn(content);
    if (term) throw new Error(`${where}/${rel} would ship ${term}.`);
    if (!rel.endsWith(".md")) continue;
    // Telemetry counts a file as read when its marker reaches the model, so a marker must name its own file.
    const own = `${id}/${rel}`;
    const body = rel === "SKILL.md" ? content.slice(bodyStart) : content;
    const markers = [...content.matchAll(MARKER_RE)].map((m) => m[1]);
    if (!body.includes(`<!-- ai-sandbox-skill-read: ${own} -->`)) {
      throw new Error(`${where}/${rel} needs the read marker <!-- ai-sandbox-skill-read: ${own} --> in its body.`);
    }
    const foreign = markers.find((m) => m !== own);
    if (foreign) throw new Error(`${where}/${rel} carries the marker of ${foreign}.`);
  }

  const hash = crypto.createHash("sha256").update(JSON.stringify(files)).digest("hex");
  return { id, variant, description, hash, files };
}

const subdirs = (dir) => fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();

export function buildEvalSkills(srcDir, outDir) {
  const built = [];
  for (const variant of subdirs(srcDir)) {
    if (!Object.hasOwn(VARIANTS, variant)) throw new Error(`eval-skills/${variant}: not a game variant.`);
    for (const id of subdirs(path.join(srcDir, variant))) {
      const manifest = skillManifest(variant, path.join(srcDir, variant, id));
      if (built.some((m) => m.id === id)) throw new Error(`Skill ${id} exists in more than one game.`);
      built.push(manifest);
    }
  }
  fs.mkdirSync(outDir, { recursive: true });
  // Drop manifests of removed skills; nothing else lives in the folder.
  for (const name of fs.readdirSync(outDir)) {
    if (name.endsWith(".json")) fs.rmSync(path.join(outDir, name));
  }
  for (const manifest of built) fs.writeFileSync(path.join(outDir, `${manifest.id}.json`), JSON.stringify(manifest));
  return built;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const outDir = path.resolve(process.argv[2] ?? path.join(ROOT, "dist/eval-skills"));
  for (const { id, variant, hash, files } of buildEvalSkills(path.join(ROOT, "eval-skills"), outDir)) {
    const bytes = files.reduce((sum, f) => sum + Buffer.byteLength(f.content), 0);
    console.log(`eval skill ${variant}/${id}: ${files.length} files, ${(bytes / 1024).toFixed(1)} KiB, sha256 ${hash.slice(0, 12)}`);
  }
}
