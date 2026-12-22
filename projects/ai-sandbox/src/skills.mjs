import fs from 'node:fs';
import path from 'node:path';

export const SKILLS_MOUNT = '/run/ai-sandbox/skills';
export const SKILL_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
export const MAX_SKILLS = 16;
const SKILL_READ_RE = /<!-- ai-sandbox-skill-read: ([a-z0-9-]+\/[A-Za-z0-9._\/-]+) -->/g;
const MARKER_HINT = 'ai-sandbox-skill-read: ';
// An agent can echo markers on purpose; the summary stays bounded.
const MAX_SKILL_READS = 200;

const inside = (child, parent) => {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

/**
 * Validate the skills to mount. `writable` lists host directories the agent can write:
 * a skill inside one, or containing one, would not stay read-only.
 */
export function normalizeSkills(raw, writable = []) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error('Invalid skills: give an array of { name, dir }.');
  if (raw.length > MAX_SKILLS) throw new Error(`Invalid skills: at most ${MAX_SKILLS} skills can be mounted.`);
  const names = new Set();
  const roots = writable.filter(Boolean).map((p) => fs.realpathSync(p));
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
    if (roots.some((root) => inside(real, root) || inside(root, real))) {
      throw new Error(`Invalid skill "${name}": ${dir} overlaps a directory the agent can write.`);
    }
    return { name, dir: path.resolve(dir) };
  });
}

/**
 * First sighting of each read marker of the run's skills, per inference request.
 * Markers are matched in decoded JSON strings, so an escaped `<` or `/` in the wire body still counts.
 */
export function createSkillReadTracker(skillNames) {
  const names = new Set(skillNames);
  const seen = new Map();
  let requests = 0;
  return {
    observe(body) {
      requests += 1;
      const stack = [body];
      while (stack.length) {
        const value = stack.pop();
        if (typeof value === 'string') {
          if (!value.includes(MARKER_HINT)) continue;
          for (const [, marker] of value.matchAll(SKILL_READ_RE)) {
            if (seen.size >= MAX_SKILL_READS) return;
            if (!seen.has(marker) && names.has(marker.slice(0, marker.indexOf('/')))) {
              seen.set(marker, { marker, request: requests, at: new Date().toISOString() });
            }
          }
        } else if (value && typeof value === 'object') {
          // Reversed onto the stack, so markers of one request are recorded in document order.
          stack.push(...Object.values(value).reverse());
        }
      }
    },
    list() {
      return [...seen.values()];
    },
  };
}
