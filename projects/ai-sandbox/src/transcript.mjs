import fs from 'node:fs';
import path from 'node:path';

// Each CLI's conversation file under the mounted /session-history directory.
const TRANSCRIPT_FILES = {
  claude: /\.jsonl$/,
  codex: /(?:^|\/)rollout-[^/]*\.jsonl$/,
  copilot: /(?:^|\/)events\.jsonl$/,
  pi: /\.jsonl$/,
  grok: /(?:^|\/)chat_history\.jsonl$/,
  antigravity: /(?:^|\/)transcript_full\.jsonl$/,
};

export const TRANSCRIPT_MAX_BYTES = 20 * 1024 * 1024;
const MAX_ENTRIES = 10_000;
const MAX_DEPTH = 8;
const NEWLINE = 0x0a;

const SECRET_PATTERNS = [
  /sbx_[0-9a-f]{64}/g, // ai-sandbox session tokens
  /seat_[A-Za-z0-9_-]{43}/g, // Tank Arena seat keys
  /\bsk-[A-Za-z0-9_-]{20,}/g, // OpenAI, Anthropic and LiteLLM keys
  /\bgh[pousr]_[A-Za-z0-9]{36,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{36,}/g,
  /\bAIza[0-9A-Za-z_-]{35}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  // A bounded base64 body, raw or with JSON-escaped newlines, so agent-written text cannot make this scan quadratic.
  /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----(?:[A-Za-z0-9+/=\s]|\\[nr]){1,16384}?-----END [A-Z ]{0,40}PRIVATE KEY-----/g,
];

/** Replaces the given secret values and known credential formats with [REDACTED]. */
export function redactSecrets(text, secrets = []) {
  let out = text;
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 8) out = out.split(secret).join('[REDACTED]');
  }
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, '[REDACTED]');
  return out;
}

// The agent can write to this directory: links are never followed and the walk reads at most MAX_ENTRIES names.
function findTranscripts(dir, cli, sinceMs) {
  const pattern = TRANSCRIPT_FILES[cli];
  const found = [];
  let seen = 0;
  const walk = (abs, rel, depth) => {
    let handle;
    try {
      handle = fs.opendirSync(abs);
    } catch {
      return;
    }
    try {
      for (let entry; seen < MAX_ENTRIES && (entry = handle.readSync());) {
        seen += 1;
        const childAbs = path.join(abs, entry.name);
        const childRel = rel ? `${rel}/${entry.name}` : entry.name;
        const stat = fs.lstatSync(childAbs, { throwIfNoEntry: false });
        if (!stat || stat.isSymbolicLink()) continue;
        if (stat.isDirectory()) {
          if (depth < MAX_DEPTH) walk(childAbs, childRel, depth + 1);
        } else if (stat.isFile() && pattern?.test(childRel) && stat.mtimeMs >= sinceMs) {
          found.push({ abs: childAbs, rel: childRel, size: stat.size, mtimeMs: stat.mtimeMs });
        }
      }
    } finally {
      handle.closeSync();
    }
  };
  walk(dir, '', 0);
  return found.sort((a, b) => a.mtimeMs - b.mtimeMs || a.rel.localeCompare(b.rel));
}

const OPEN_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

// A file swapped for a link or a FIFO after the walk is read as empty, never followed or waited on.
function readRange(file, start, length) {
  let fd;
  try {
    fd = fs.openSync(file.abs, OPEN_FLAGS);
  } catch {
    return Buffer.alloc(0);
  }
  try {
    if (!fs.fstatSync(fd).isFile()) return Buffer.alloc(0);
    const buf = Buffer.alloc(Math.max(0, length));
    const read = fs.readSync(fd, buf, 0, buf.length, start);
    return buf.subarray(0, read);
  } finally {
    fs.closeSync(fd);
  }
}

const terminated = (buf) => (buf.length && buf.at(-1) !== NEWLINE ? Buffer.concat([buf, Buffer.from('\n')]) : buf);
const header = (file, extra) => Buffer.from(`${JSON.stringify({ transcriptFile: file.rel, bytes: file.size, ...extra })}\n`);

// Keeps the start and the end of an oversized session, in whole lines so no secret is cut in half.
function headAndTail(files, maxBytes) {
  const head = [];
  let keptBytes = 0;
  let budget = Math.floor(maxBytes / 2);
  let cut = { index: files.length, offset: 0 };
  for (const [index, file] of files.entries()) {
    const h = header(file);
    if (budget < h.length) {
      cut = { index, offset: 0 };
      break;
    }
    budget -= h.length;
    if (file.size < budget) {
      head.push(h, terminated(readRange(file, 0, file.size)));
      keptBytes += file.size;
      budget -= file.size + 1;
      continue;
    }
    const part = readRange(file, 0, budget);
    const kept = part.subarray(0, part.lastIndexOf(NEWLINE) + 1);
    head.push(h, kept);
    keptBytes += kept.length;
    cut = { index, offset: kept.length };
    break;
  }

  const tail = [];
  budget = maxBytes - Math.floor(maxBytes / 2);
  for (let index = files.length - 1; index >= cut.index; index--) {
    const file = files[index];
    const from = index === cut.index ? cut.offset : 0;
    const h = header(file, from ? { fromByte: from } : {});
    if (budget <= h.length) break;
    budget -= h.length;
    if (file.size - from <= budget) {
      tail.unshift(h, terminated(readRange(file, from, file.size - from)));
      keptBytes += file.size - from;
      budget -= file.size - from + 1;
      continue;
    }
    // One byte before the window shows whether it starts on a line boundary.
    const start = file.size - budget;
    const part = readRange(file, start - 1, budget + 1);
    const newline = part.indexOf(NEWLINE);
    const kept = newline === -1 ? part.subarray(part.length) : part.subarray(newline + 1);
    tail.unshift(header(file, { fromByte: file.size - kept.length }), terminated(kept));
    keptBytes += kept.length;
    break;
  }
  return { head, tail, keptBytes };
}

/**
 * Copies a CLI's session transcript from its history directory into one host-only JSONL file.
 * Each source file follows a {"transcriptFile": ...} line. Beyond maxBytes the middle of the
 * session is replaced by a {"transcriptTruncated": ...} line. Known secrets are redacted.
 */
export function collectTranscript({ cli, dir, out, sinceMs = 0, maxBytes = TRANSCRIPT_MAX_BYTES, secrets = [] }) {
  const files = findTranscripts(dir, cli, sinceMs);
  if (!files.length) return { path: null, files: 0, bytes: 0, truncated: false };
  const total = files.reduce((n, file) => n + header(file).length + file.size + 1, 0);
  let parts = null;
  let omittedBytes = 0;
  if (total > maxBytes) {
    const { head, tail, keptBytes } = headAndTail(files, maxBytes);
    omittedBytes = files.reduce((n, file) => n + file.size, 0) - keptBytes;
    const marker = Buffer.from(`${JSON.stringify({ transcriptTruncated: true, omittedBytes, limitBytes: maxBytes })}\n`);
    // Over the limit by headers alone, nothing is left out.
    if (omittedBytes > 0) parts = [...head, marker, ...tail];
  }
  parts ??= files.flatMap((file) => [header(file), terminated(readRange(file, 0, file.size))]);
  const text = redactSecrets(Buffer.concat(parts).toString('utf8'), secrets);
  fs.mkdirSync(path.dirname(out), { recursive: true, mode: 0o700 });
  // Never write through a planted link.
  fs.rmSync(out, { force: true });
  fs.writeFileSync(out, text, { flag: 'wx', mode: 0o600 });
  return { path: out, files: files.length, bytes: Buffer.byteLength(text), truncated: omittedBytes > 0 };
}
