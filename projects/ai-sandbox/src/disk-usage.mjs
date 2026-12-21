import fsp from 'node:fs/promises';
import path from 'node:path';

// The agent owns these trees, so it can cause these on purpose to hide part of a tree from the host.
const HIDING_ERRORS = new Set(['EACCES', 'EPERM', 'ENAMETOOLONG', 'ELOOP']);
// tmpfs pages count against the writing container's memory limit, so a RAM-backed root needs no floor.
const TMPFS_MAGIC = 0x01021994;
const SEP = Buffer.from(path.sep);

const allocated = (stat) => (Number.isFinite(stat.blocks) ? stat.blocks * 512 : stat.size);
const join = (dir, name) => (dir.length ? Buffer.concat([dir, SEP, name]) : name);

/**
 * Bytes allocated and entries under each agent-writable host tree in roots ([{ path, label }]),
 * never following a link. Names stay bytes, so one that is not valid UTF-8 still resolves.
 * A walk stops after maxEntries + 1 entries or timeLimitMs, with `complete` false.
 * `hidden` is the container path of a folder or file the host could not inspect.
 */
export async function measureDiskUse(roots, { maxEntries, timeLimitMs, now = Date.now }) {
  const until = now() + timeLimitMs;
  const use = { bytes: 0, entries: 0, complete: false, hidden: null };
  const hide = (root, rel) => {
    const shown = rel.toString('utf8').split(path.sep).join('/');
    use.hidden = shown ? `${root.label}/${shown}` : root.label;
    return use;
  };
  for (const root of roots) {
    const base = Buffer.from(root.path);
    // Depth-first with one open folder at a time; a frame keeps only the names of folders still to visit.
    const stack = [{ rel: Buffer.alloc(0), dirs: null }];
    while (stack.length) {
      const frame = stack.at(-1);
      if (frame.dirs) {
        const name = frame.dirs.pop();
        if (name === undefined) stack.pop();
        else stack.push({ rel: join(frame.rel, name), dirs: null });
        continue;
      }
      frame.dirs = [];
      const dir = frame.rel.length ? join(base, frame.rel) : base;
      let handle;
      try {
        handle = await fsp.opendir(dir, { encoding: 'buffer' });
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
            stat = await fsp.lstat(join(dir, entry.name));
          } catch (err) {
            if (HIDING_ERRORS.has(err.code)) return hide(root, join(frame.rel, entry.name));
            // Removed meanwhile: ordinary churn.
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

function diskLimitReason(use, { roots, maxBytes, maxEntries }) {
  if (use.hidden) return `${use.hidden} cannot be read by the host, so its disk use cannot be checked.`;
  const where = `${roots.map((r) => r.label).join(' and ')} ${roots.length > 1 ? 'hold' : 'holds'}`;
  if (use.entries > maxEntries) return `${where} more than ${maxEntries} files and folders.`;
  if (use.bytes > maxBytes) return `${where} ${formatBytes(use.bytes)}, over the ${formatBytes(maxBytes)} limit.`;
  return null;
}

// The first filesystem among paths ([{ path, label }]) with less than minFreeBytes available, or null.
async function lowFreeSpace(paths, minFreeBytes) {
  for (const { path: where, label } of paths) {
    let stat;
    try {
      stat = await fsp.statfs(where);
    } catch {
      continue;
    }
    if (stat.type === TMPFS_MAGIC) continue;
    const freeBytes = stat.bavail * stat.bsize;
    if (freeBytes < minFreeBytes) {
      return {
        reason: `${label} has ${formatBytes(freeBytes)} free on the host, below the ${formatBytes(minFreeBytes)} floor.`,
        freeBytes,
      };
    }
  }
  return null;
}

/**
 * Checks the watch { roots, maxBytes, maxEntries, minFreeBytes, freeSpace: [{ path, label }] }:
 * free space first, as it also catches writes no walk can see, then the walk. Returns { reason, ... } or null.
 * A walk cut short by timeLimitMs is judged on what it counted.
 */
export async function checkDiskLimits(watch, { timeLimitMs }) {
  if (watch.minFreeBytes > 0) {
    const low = await lowFreeSpace(watch.freeSpace ?? watch.roots, watch.minFreeBytes);
    if (low) return low;
  }
  const use = await measureDiskUse(watch.roots, { maxEntries: watch.maxEntries, timeLimitMs });
  const reason = diskLimitReason(use, watch);
  return reason && { reason, bytes: use.bytes, entries: use.entries };
}
