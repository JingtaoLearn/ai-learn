import fsp from 'node:fs/promises';
import path from 'node:path';

// The agent owns these trees, so it can cause these on purpose to hide part of a tree from the host.
const HIDING_ERRORS = new Set(['EACCES', 'EPERM', 'ENAMETOOLONG', 'ELOOP']);

const allocated = (stat) => (Number.isFinite(stat.blocks) ? stat.blocks * 512 : stat.size);

/**
 * Bytes allocated and entries under each agent-writable host tree in roots ([{ path, label }]),
 * never following a link. A walk stops after maxEntries + 1 entries or timeLimitMs, with `complete` false.
 * `hidden` is the container path of a folder or file the host could not inspect.
 */
export async function measureDiskUse(roots, { maxEntries, timeLimitMs, now = Date.now }) {
  const until = now() + timeLimitMs;
  const use = { bytes: 0, entries: 0, complete: false, hidden: null };
  const hide = (root, rel) => {
    use.hidden = rel ? `${root.label}/${rel.split(path.sep).join('/')}` : root.label;
    return use;
  };
  for (const root of roots) {
    // Depth-first with one open folder at a time; a frame keeps only the names of folders still to visit.
    const stack = [{ rel: '', dirs: null }];
    while (stack.length) {
      const frame = stack.at(-1);
      if (frame.dirs) {
        const name = frame.dirs.pop();
        if (name === undefined) stack.pop();
        else stack.push({ rel: path.join(frame.rel, name), dirs: null });
        continue;
      }
      frame.dirs = [];
      const dir = path.join(root.path, frame.rel);
      let handle;
      try {
        handle = await fsp.opendir(dir);
      } catch (err) {
        if (HIDING_ERRORS.has(err.code)) return hide(root, frame.rel);
        continue;
      }
      try {
        for await (const entry of handle) {
          if (++use.entries > maxEntries || now() > until) return use;
          if (entry.isDirectory()) {
            frame.dirs.push(entry.name);
            continue;
          }
          let stat;
          try {
            stat = await fsp.lstat(path.join(dir, entry.name));
          } catch (err) {
            if (HIDING_ERRORS.has(err.code)) return hide(root, path.join(frame.rel, entry.name));
            continue;
          }
          if (stat.isDirectory()) frame.dirs.push(entry.name);
          else use.bytes += allocated(stat);
        }
      } catch (err) {
        if (HIDING_ERRORS.has(err.code)) return hide(root, frame.rel);
      }
    }
  }
  use.complete = true;
  return use;
}

function formatBytes(n) {
  if (n >= 2 ** 30) return `${(n / 2 ** 30).toFixed(2)} GiB`;
  if (n >= 2 ** 20) return `${(n / 2 ** 20).toFixed(2)} MiB`;
  return `${n} bytes`;
}

/** Why a measurement breaks the limit, worded for the run result and the caller's error; null within it. */
export function diskLimitReason(use, { roots, maxBytes, maxEntries }) {
  if (use.hidden) return `${use.hidden} cannot be read by the host, so its disk use cannot be checked.`;
  const where = `${roots.map((r) => r.label).join(' and ')} ${roots.length > 1 ? 'hold' : 'holds'}`;
  if (use.entries > maxEntries) return `${where} more than ${maxEntries} files and folders.`;
  if (use.bytes > maxBytes) return `${where} ${formatBytes(use.bytes)}, over the ${formatBytes(maxBytes)} limit.`;
  return null;
}
