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

const FRONTMATTER_KEYS = ["name", "description"];
// YAML 1.1 and 1.2 read these plain scalars as booleans or null.
const YAML_WORDS = /^(?:y|n|yes|no|on|off|true|false|null)$/i;

/** SKILL.md's frontmatter in a subset every YAML parser reads alike: `name: value` and `description: value`, plain one-line strings. */
function frontmatter(text, where) {
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(text);
  if (!match) throw new Error(`${where} needs YAML frontmatter between --- lines.`);
  const fields = {};
  for (const line of match[1].split("\n")) {
    const kv = /^([a-z]+): (.*)$/.exec(line);
    if (!kv || !FRONTMATTER_KEYS.includes(kv[1]) || Object.hasOwn(fields, kv[1])) {
      throw new Error(`${where}: the frontmatter may hold only one name and one description line, each "key: value"; found ${JSON.stringify(line)}.`);
    }
    const [, key, value] = kv;
    const issue = !/^\p{L}/u.test(value) ? "must start with a letter (no quotes or YAML indicators)"
      : /\s$/.test(value) ? "must not end with whitespace"
        : /\p{Cc}/u.test(value) ? "must not contain tabs or control characters"
          : value.includes(": ") || value.endsWith(":") ? "must not contain \": \" or end with \":\""
            : value.includes(" #") ? "must not contain \" #\""
              : YAML_WORDS.test(value) ? "must not be a YAML boolean or null"
                : null;
    if (issue) throw new Error(`${where}: the ${key} ${issue}.`);
    fields[key] = value;
  }
  // Claude's skill rules.
  if (/[<>]/.test(fields.description ?? "")) throw new Error(`${where}: the description must not contain < or >.`);
  if (/claude|anthropic/i.test(fields.name ?? "")) throw new Error(`${where}: the name must not contain "claude" or "anthropic".`);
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
    const term = hiddenTermIn(`${id}/${rel}`) ?? hiddenTermIn(content);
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

/** The published lock: skill id -> the hash an experiment may have pinned. */
export const PUBLISHED_FILE = "published.json";

export function buildEvalSkills(srcDir, outDir) {
  const lockFile = path.join(srcDir, PUBLISHED_FILE);
  const published = fs.existsSync(lockFile) ? JSON.parse(fs.readFileSync(lockFile, "utf8")) : {};
  const built = [];
  for (const variant of subdirs(srcDir)) {
    if (!Object.hasOwn(VARIANTS, variant)) throw new Error(`eval-skills/${variant}: not a game variant.`);
    for (const id of subdirs(path.join(srcDir, variant))) {
      const manifest = skillManifest(variant, path.join(srcDir, variant, id));
      if (built.some((m) => m.id === id)) throw new Error(`Skill ${id} exists in more than one game.`);
      built.push(manifest);
    }
  }
  for (const { id, hash } of built) {
    if (!Object.hasOwn(published, id)) {
      throw new Error(`Skill ${id} is not published: add "${id}": "${hash}" to eval-skills/${PUBLISHED_FILE}.`);
    }
    if (published[id] !== hash) {
      throw new Error(`Skill ${id} changed after publishing (hash ${hash}, published ${published[id]}); ship the change as a new skill id.`);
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
