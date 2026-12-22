import fs from 'node:fs';
import path from 'node:path';

export const SKILLS_MOUNT = '/run/ai-sandbox/skills';
export const SKILL_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
export const MAX_SKILLS = 16;
export const MAX_SKILL_ENTRIES = 512;
export const MAX_SKILL_DEPTH = 8;
const MARKER_RE = /<!-- ai-sandbox-skill-read: ([a-z0-9-]+\/[A-Za-z0-9._\/-]+) -->/g;
// In a request the marker can also sit in a JSON-encoded string, its angle brackets as JSON unicode escapes.
const REQUEST_MARKER_RE =
  /(?:<|\\u003[cC])!-- ai-sandbox-skill-read: ([a-z0-9-]+\/[A-Za-z0-9._\/-]+) --(?:>|\\u003[eE])/g;
const MARKER_HINT = 'ai-sandbox-skill-read: ';
// Larger skill files are mounted but not searched for markers.
const MAX_MARKER_SCAN_BYTES = 1024 * 1024;
const MAX_SKILL_READS = 200;

const inside = (child, parent) => {
  const rel = path.relative(parent, child);
  return rel === '' || !(rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel));
};

// Real path of a file that may not exist yet: its nearest existing ancestor, resolved, plus the rest.
function realpathAhead(p) {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync(abs);
  } catch (err) {
    const parent = path.dirname(abs);
    if (err.code !== 'ENOENT' || parent === abs) throw err;
    return path.join(realpathAhead(parent), path.basename(abs));
  }
}

// Only regular files and directories, within the caps; returns the read markers the files hold.
function scanSkillTree(name, dir) {
  const markers = new Set();
  let entries = 0;
  const walk = (abs, rel, depth) => {
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      if (++entries > MAX_SKILL_ENTRIES) {
        throw new Error(`Invalid skill "${name}": ${dir} holds more than ${MAX_SKILL_ENTRIES} files and directories.`);
      }
      const child = path.join(abs, entry.name);
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (depth > MAX_SKILL_DEPTH) {
        throw new Error(`Invalid skill "${name}": ${childRel} is nested deeper than ${MAX_SKILL_DEPTH} levels.`);
      }
      if (entry.isDirectory()) {
        walk(child, childRel, depth + 1);
      } else if (entry.isFile()) {
        if (fs.statSync(child).size > MAX_MARKER_SCAN_BYTES) continue;
        const data = fs.readFileSync(child);
        if (data.includes(0)) continue;
        for (const [, marker] of data.toString('utf8').matchAll(MARKER_RE)) {
          if (marker.startsWith(`${name}/`)) markers.add(marker);
        }
      } else {
        throw new Error(`Invalid skill "${name}": ${childRel} is a link or special file; use only regular files and directories.`);
      }
    }
  };
  walk(dir, '', 1);
  return [...markers];
}

/**
 * Validate the skills to mount. `writable` lists host directories the agent can write: a skill inside one, or
 * containing one, would not stay read-only. `writeTargets` lists directories where new files appear during the run
 * (scratch directories, output files): a skill must not contain one.
 * Each result carries the read markers found in the skill's files.
 */
export function normalizeSkills(raw, writable = [], writeTargets = []) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error('Invalid skills: give an array of { name, dir }.');
  if (raw.length > MAX_SKILLS) throw new Error(`Invalid skills: at most ${MAX_SKILLS} skills can be mounted.`);
  const names = new Set();
  const roots = writable.filter(Boolean).map((p) => fs.realpathSync(p));
  const targets = writeTargets.filter(Boolean).map(realpathAhead);
  return raw.map((skill) => {
    const name = skill?.name;
    if (typeof name !== 'string' || !SKILL_NAME_RE.test(name)) {
      throw new Error(`Invalid skill name ${JSON.stringify(name)}: use 1-64 lowercase letters, digits and inner hyphens.`);
    }
    if (names.has(name)) throw new Error(`Invalid skills: "${name}" is listed twice.`);
    names.add(name);
    const dir = skill.dir;
    if (typeof dir !== 'string' || !path.isAbsolute(dir)) {
      throw new Error(`Invalid skill "${name}": dir must be an absolute host path.`);
    }
    // A colon would split the `-v` mount specification.
    if (dir.replace(/^[A-Za-z]:[\\/]/, '').includes(':')) {
      throw new Error(`Invalid skill "${name}": dir must not contain ":".`);
    }
    let stat;
    try {
      stat = fs.lstatSync(dir);
    } catch {
      throw new Error(`Invalid skill "${name}": ${dir} does not exist.`);
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`Invalid skill "${name}": ${dir} must be a directory, not a link.`);
    }
    let manifest;
    try {
      manifest = fs.lstatSync(path.join(dir, 'SKILL.md'));
    } catch {
      manifest = null;
    }
    if (!manifest?.isFile()) throw new Error(`Invalid skill "${name}": ${dir} has no regular SKILL.md file.`);
    const real = fs.realpathSync(dir);
    if (roots.some((root) => inside(real, root) || inside(root, real)) || targets.some((target) => inside(target, real))) {
      throw new Error(`Invalid skill "${name}": ${dir} overlaps a directory the agent or the run can write.`);
    }
    return { name, dir: path.resolve(dir), markers: scanSkillTree(name, dir) };
  });
}

/**
 * First sighting of each known read marker, per inference request. `markers` are the ones the mounted skill files
 * hold, so a marker the agent makes up is ignored. Telemetry never fails a request.
 */
export function createSkillReadTracker(markers) {
  const known = new Set(markers);
  const seen = new Map();
  let requests = 0;
  const scan = (body) => {
    const stack = [body];
    while (stack.length) {
      const value = stack.pop();
      if (typeof value === 'string') {
        if (!value.includes(MARKER_HINT)) continue;
        for (const [, marker] of value.matchAll(REQUEST_MARKER_RE)) {
          if (seen.size >= MAX_SKILL_READS) return;
          if (known.has(marker) && !seen.has(marker)) {
            seen.set(marker, { marker, request: requests, at: new Date().toISOString() });
          }
        }
      } else if (value && typeof value === 'object') {
        // Pushed in reverse, so markers of one request are recorded in document order.
        const values = Object.values(value);
        for (let i = values.length - 1; i >= 0; i--) stack.push(values[i]);
      }
    }
  };
  return {
    observe(body) {
      requests += 1;
      if (!known.size) return;
      try {
        scan(body);
      } catch {
        // A body the scan cannot walk only loses its markers.
      }
    },
    list() {
      return [...seen.values()];
    },
  };
}
