import crypto from "node:crypto";
import nodeFs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createExperimentBudget } from "./eval-budget.mjs";
import { isArenaOrigin, withSeatApi } from "./eval-seat-api.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");
const AI_SANDBOX_INDEX = path.resolve(REPO_ROOT, "projects/ai-sandbox/src/index.mjs");

const TRANSIENT_UPSTREAM_STATUS = new Set([429, 500, 502, 503, 504]);
const TRANSIENT_TRANSPORT_ERROR_RE =
  /messages_translation_error|unexpected error occurred during streaming|upstream_stream_read_error|stream was interrupted|UND_ERR_BODY_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|Body Timeout Error|Headers Timeout Error|ECONNRESET|ETIMEDOUT|socket hang up/i;
// A bare number such as "line 500" must not count, and stdout may echo tool output such as an arena HTTP 500.
const TRANSIENT_STATUS_RE = /\b(?:status(?:[ _]?code)?|HTTP(?:\/[\d.]+)?)["']?\s*[:=]?\s*(?:429|500|502|503|504)\b/i;

function isTransientSandboxCrash(runResult) {
  if (!runResult || typeof runResult.exitCode !== "number" || runResult.exitCode === 0 || runResult.timedOut ||
      runResult.diskLimitExceeded) {
    return false;
  }
  if (TRANSIENT_UPSTREAM_STATUS.has(runResult.proxy?.lastStatus)) return true;
  const stderr = runResult.stderr || "";
  return TRANSIENT_TRANSPORT_ERROR_RE.test(`${stderr}\n${runResult.stdout || ""}`) || TRANSIENT_STATUS_RE.test(stderr);
}

const USAGE_FIELDS = ["inputTokens", "outputTokens", "cacheReadTokens", "reasoningTokens"];

// Null is a provider that gave no reasoning count, not zero: only another attempt's real count replaces it.
function addUsageField(k, a, b) {
  if (k !== "reasoningTokens" || (a !== null && b !== null)) return (a || 0) + (b || 0);
  const known = (a || 0) + (b || 0);
  return known > 0 ? known : null;
}

// Cost is settled per attempt by the budget; only usage is summed here.
function mergeUsage(first, second) {
  if (!first) return second;
  if (!second) return first;
  const usage = Object.fromEntries(
    USAGE_FIELDS.map((k) => [k, addUsageField(k, first.usage?.[k], second.usage?.[k])])
  );
  usage.cacheHitRate = usage.inputTokens > 0
    ? Number(((usage.cacheReadTokens / usage.inputTokens) * 100).toFixed(2))
    : 0;
  return {
    usage,
    effortsObserved: Array.from(new Set([...(first.effortsObserved || []), ...(second.effortsObserved || [])]))
  };
}

function sumKnown(costs) {
  return Number(costs.reduce((a, b) => a + b, 0).toFixed(8));
}

// Returns what this attempt added, for its own record.
function settleAttempt(task, billing, summary) {
  const settled = billing.finish(summary);
  task.costUsd = sumKnown([task.costUsd ?? 0, settled.usd]);
  if (settled.incomplete) task.costIncomplete = true;
  for (const k of ["unmeteredRequests", "totalRequests"]) {
    if (settled[k]) task[k] = (task[k] ?? 0) + settled[k];
  }
  const usage = mergeUsage(task.attempts > 1 ? { usage: task, effortsObserved: task.effortsObserved } : null, summary);
  if (usage) {
    for (const k of USAGE_FIELDS) task[k] = usage.usage?.[k] ?? null;
    task.cacheHitRate = usage.usage?.cacheHitRate ?? null;
    task.effortsObserved = Array.isArray(usage.effortsObserved) ? usage.effortsObserved : [];
  }
  if (task.harnessProfile && summary?.profileTools) task.profileTools = summary.profileTools;
  if (task.skills?.length && Array.isArray(summary?.skillReads)) recordSkillReads(task, summary.skillReads);
  if (summary) {
    task.cliVersion = summary.cliVersion;
    const attempt = task.attemptLog?.find(a => a.attempt === task.attempts);
    if (attempt) attempt.cliVersion = summary.cliVersion;
  }
  delete task.pendingBill;
  return settled;
}

// First sighting per skill file over all attempts; a resumed session re-sends what it already read.
function recordSkillReads(task, reads) {
  const known = task.skillReads ?? [];
  for (const { marker, request, at } of reads) {
    if (typeof marker !== "string" || known.some(r => r.marker === marker)) continue;
    known.push({ marker, request, at, attempt: task.attempts });
  }
  task.skillReads = known;
}

// A final receipt, or else the charge journal, which a crash may leave without its last line: only a subtotal.
function readSettlement(fs, bills, id, logger) {
  if (!/^[0-9a-f-]{36}$/.test(id)) return null;
  const receipt = path.join(bills, `${id}.json`);
  if (fs.existsSync(receipt)) {
    try {
      return JSON.parse(fs.readFileSync(receipt, "utf8"));
    } catch (err) {
      logger.error("[eval-runner] Incomplete host billing receipt:", err.message);
    }
  }
  if (!fs.existsSync(`${receipt}.charges`)) return null;
  // Discard a partial final line after a crash. The subtotal may already include a peer snapshot.
  const known = fs.readFileSync(`${receipt}.charges`, "utf8").split("\n").slice(0, -1).map(Number)
    .filter(n => Number.isFinite(n) && n >= 0);
  return { cost: { source: "unavailable", totalUsd: sumKnown(known), totalRequests: known.length } };
}

function attemptEnd(result, thrown) {
  if (thrown || result?.diskLimitExceeded ||
      (typeof result?.exitCode === "number" && result.exitCode !== 0 && !result.timedOut)) {
    // A receipt from a CLI stopped from outside, e.g. after a lost claim, is an interruption.
    return result?.interrupted ? "interrupted" : "error";
  }
  return result?.timedOut ? "timeout" : "completed";
}

// A CLI that ended on its own or at its deadline leaves a draft to register; one stopped at its disk limit never does.
function leftDraft(result) {
  return Boolean((result?.exitCode === 0 || result?.timedOut) && !result.diskLimitExceeded);
}

// Durations sum attempts' active time; closing an attempt again replaces its earlier estimate.
function closeAttempt(task, record, endedMs, exitCode, reason) {
  const activeSec = Math.max(0, Math.round((endedMs - Date.parse(record.startedAt)) / 1000));
  task.durationSec = (task.durationSec ?? 0) - (record.activeSec ?? 0) + activeSec;
  Object.assign(record, { endedAt: new Date(endedMs).toISOString(), activeSec, exitCode, reason });
}

// Per attempt, the bound of its transcript: a CLI's headless output is far smaller than its session record.
const AGENT_LOG_MAX_BYTES = 20 * 1024 * 1024;

// Host-only and append-only, so every attempt keeps its output, even one cut short with its Runner.
// Never throws: write() runs inside the sandbox's stream handlers.
export function agentLog(fs, file, logger, maxBytes = AGENT_LOG_MAX_BYTES) {
  let stream = null;
  let room = maxBytes;
  let dropping = false;
  let reported = false;
  const append = text => {
    try {
      fs.appendFileSync(file, text, { mode: 0o600 });
      return true;
    } catch (err) {
      // Once per attempt: a full disk must not flood the Runner's own log too.
      if (!reported) {
        reported = true;
        try {
          logger.error(`[eval-runner] Cannot write agent log ${file}:`, err?.message);
        } catch {}
      }
      return false;
    }
  };
  // Output past the cap, or after a failed write, is dropped; the cap leaves one notice.
  const output = text => {
    if (dropping) return;
    const bytes = Buffer.byteLength(text);
    if (bytes > room) {
      dropping = true;
      append(`\n--- output truncated: this log keeps ${maxBytes} bytes of output per attempt ---\n`);
    } else if (append(text)) {
      room -= bytes;
    } else {
      dropping = true;
    }
  };
  return {
    start(record, task) {
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      } catch (err) {
        logger.error(`[eval-runner] Cannot create agent log folder:`, err.message);
      }
      append(`\n=== attempt ${record.attempt} started ${record.startedAt} (${task.cli} / ${task.model}) ===\n`);
    },
    write(name, text) {
      try {
        output(name === stream ? text : `--- ${(stream = name)} ---\n${text}`);
      } catch {}
    },
    end(result, footer) {
      // A sandbox that does not stream still returns its captured output.
      if (stream === null && (result?.stdout || result?.stderr)) {
        output(`--- stdout ---\n${result.stdout || ""}\n--- stderr ---\n${result.stderr || ""}\n`);
      }
      const transcript = result?.transcript;
      if (transcript) {
        append(transcript.path
          ? `\n--- transcript: ${path.basename(transcript.path)} (${transcript.bytes} bytes${transcript.truncated ? ", truncated" : ""}) ---`
          : `\n--- transcript: ${transcript.error ? "not saved" : "none, the CLI wrote no session file"} ---`);
      }
      append(`\n=== attempt ${footer} ===\n`);
    }
  };
}

// Registry fields the assigned task fixes; anything else is not this task's submission.
function receiptMismatch(record, expected) {
  for (const [field, want] of Object.entries(expected)) {
    const got = record[field] ?? null;
    const same = field === "name" ? String(got).toLowerCase() === want.toLowerCase() : got === want;
    if (!same) return `${field} is ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`;
  }
  return null;
}

// The server's limit (src/sandbox/validator.ts); a larger draft can never validate.
export const MAX_STRATEGY_BYTES = 64 * 1024;
// A draft over this is never read, let alone cut short and registered.
const STRATEGY_READ_BYTES = MAX_STRATEGY_BYTES + 1024;
// The agent decides how many entries its workspace holds.
const FALLBACK_MAX_ENTRIES = 10_000;
// A link or FIFO is refused at open, never followed or waited on.
const DRAFT_OPEN_FLAGS = nodeFs.constants.O_RDONLY | (nodeFs.constants.O_NOFOLLOW ?? 0) | (nodeFs.constants.O_NONBLOCK ?? 0);

// The whole text of a regular file of at most `max` bytes, else null.
function readDraft(fs, fd, max) {
  const buf = Buffer.alloc(max + 1);
  let size = 0;
  for (let got; size < buf.length && (got = fs.readSync(fd, buf, size, buf.length - size, size)) > 0;) size += got;
  return size > max ? null : buf.toString("utf8", 0, size);
}

// A draft changed after deadlineMs does not count: ctime, unlike mtime, cannot be set back by the agent.
export function readChangedStrategy(fs, workDir, parentCode, logger, deadlineMs = null) {
  const root = fs.realpathSync(workDir);
  const candidates = [];
  let examined = 0;
  const walk = (dir, depth) => {
    if (depth > 3) return;
    let handle;
    try {
      handle = fs.opendirSync(dir);
    } catch (err) {
      logger.error(`[eval-runner] Cannot list ${dir}:`, err.message);
      return;
    }
    // A folder's own files before its subfolders, so a large subfolder cannot use up the entries first.
    const subdirs = [];
    try {
      for (let ent; examined < FALLBACK_MAX_ENTRIES && (ent = handle.readSync());) {
        examined++;
        if (ent.name === "node_modules" || ent.name.startsWith(".")) continue;
        const full = path.join(dir, ent.name);
        if (!ent.isDirectory() && ent.name !== "strategy.js") continue;
        try {
          const stat = fs.lstatSync(full);
          if (stat.isSymbolicLink()) continue;
          const real = fs.realpathSync(full);
          const rel = path.relative(root, real);
          if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) continue;
          if (stat.isDirectory()) subdirs.push(full);
          else if (stat.isFile()) candidates.push({ real, atRoot: depth === 0, mtimeMs: stat.mtimeMs });
        } catch (err) {
          logger.error(`[eval-runner] Cannot inspect ${full}:`, err.message);
        }
      }
    } catch (err) {
      logger.error(`[eval-runner] Cannot list ${dir}:`, err.message);
    } finally {
      handle.closeSync();
    }
    for (const sub of subdirs) walk(sub, depth + 1);
  };
  walk(workDir, 0);
  if (examined >= FALLBACK_MAX_ENTRIES) logger.error(`[eval-runner] Looked for strategy.js in only ${examined} entries of ${workDir}.`);
  candidates.sort((a, b) => Number(b.atRoot) - Number(a.atRoot) || b.mtimeMs - a.mtimeMs);
  let late = false;
  for (const { real } of candidates) {
    try {
      const fd = fs.openSync(real, DRAFT_OPEN_FLAGS);
      try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile()) continue;
        const code = stat.size > STRATEGY_READ_BYTES ? null : readDraft(fs, fd, STRATEGY_READ_BYTES);
        if (code === null) {
          logger.error(`[eval-runner] Not registering ${real}: over ${MAX_STRATEGY_BYTES} bytes.`);
          continue;
        }
        if (!code.trim() || code === parentCode) continue;
        if (deadlineMs != null && Math.max(stat.mtimeMs, stat.ctimeMs) > deadlineMs) {
          late = true;
          continue;
        }
        return { code, late };
      } finally {
        fs.closeSync(fd);
      }
    } catch (err) {
      logger.error(`[eval-runner] Cannot read ${real}:`, err.message);
    }
  }
  return { code: null, late };
}

export function writeSafeFile(fs, file, text, mode) {
  // Never follow a symlink planted by a container agent: rm removes the link itself, and O_EXCL refuses any survivor.
  fs.rmSync(file, { recursive: true, force: true });
  fs.writeFileSync(file, text, { encoding: "utf8", flag: "wx" });
  if (mode !== undefined) fs.chmodSync(file, mode);
}

function writeReadOnly(fs, file, text) {
  writeSafeFile(fs, file, text, 0o444);
}

const REFERENCE_PATH_RE = /^[\w-][\w.-]*(?:\/[\w-][\w.-]*)*$/;

// The official rules, match driver and ranking code, sample maps and a local match runner, as ./reference/.
async function writeReference(fs, apiJson, envApi, variant, workDir) {
  const { hash, files } = await apiJson(`${envApi}/games/${variant}/reference`);
  if (!Array.isArray(files) || crypto.createHash("sha256").update(JSON.stringify(files)).digest("hex") !== hash) {
    throw new Error("The engine reference does not match its hash.");
  }
  if (files.some((f) => typeof f.content !== "string" || !REFERENCE_PATH_RE.test(f.path))) {
    throw new Error("The engine reference has an unsafe path.");
  }
  const dir = path.join(workDir, "reference");
  fs.rmSync(dir, { recursive: true, force: true });
  for (const { path: rel, content } of files) {
    const file = path.join(dir, ...rel.split("/"));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeReadOnly(fs, file, content);
  }
  return hash;
}

const SKILL_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const filesHash = files => crypto.createHash("sha256").update(JSON.stringify(files)).digest("hex");

// Plain files and folders only, as the build hashed them; null for anything else, such as a link.
function readSkillTree(fs, dir, prefix = "") {
  const files = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isSymbolicLink()) return null;
    if (ent.isDirectory()) {
      const sub = readSkillTree(fs, full, `${prefix}${ent.name}/`);
      if (!sub) return null;
      files.push(...sub);
    } else if (ent.isFile()) {
      files.push({ path: `${prefix}${ent.name}`, content: fs.readFileSync(full, "utf8") });
    } else {
      return null;
    }
  }
  return files;
}

function skillDirHash(fs, dir) {
  try {
    if (!fs.lstatSync(dir).isDirectory()) return null;
    const files = readSkillTree(fs, dir);
    return files && filesHash(files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)));
  } catch {
    return null;
  }
}

// Folders of a tree, deepest first; never through a link.
function skillDirs(fs, dir) {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat?.isDirectory()) return [];
  const subs = fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory() && !e.isSymbolicLink());
  return [...subs.flatMap(e => skillDirs(fs, path.join(dir, e.name))), dir];
}

function writeSkillDir(fs, dir, files) {
  // A read-only folder from an earlier write must become writable again to be removed.
  for (const sub of skillDirs(fs, dir)) fs.chmodSync(sub, 0o755);
  fs.rmSync(dir, { recursive: true, force: true });
  for (const { path: rel, content } of files) {
    const file = path.join(dir, ...rel.split("/"));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeReadOnly(fs, file, content);
  }
  for (const sub of skillDirs(fs, dir)) fs.chmodSync(sub, 0o555);
}

// Each pinned skill, verified and read-only in <root>/<hash>/<id>/: outside every workspace, shared by tasks that pin it.
export async function mountSkills(fs, apiJson, root, pins) {
  const mounts = [];
  for (const pin of pins) {
    if (!SKILL_ID_RE.test(pin?.id) || !/^[a-f0-9]{64}$/.test(pin?.hash)) throw new Error(`Invalid skill pin ${JSON.stringify(pin)}.`);
    const dir = path.join(root, pin.hash, pin.id);
    if (skillDirHash(fs, dir) !== pin.hash) {
      const { id, hash, files } = await apiJson(`/api/eval/runner/skills/${pin.id}`);
      if (id !== pin.id || hash !== pin.hash || !Array.isArray(files) || filesHash(files) !== hash) {
        throw Object.assign(new Error(`Skill ${pin.id} does not match the hash pinned at creation.`), { code: "SKILL_PIN_MISMATCH" });
      }
      if (files.some(f => typeof f.content !== "string" || !REFERENCE_PATH_RE.test(f.path)) || !files.some(f => f.path === "SKILL.md")) {
        throw new Error(`Skill ${pin.id} has an unsafe path or no SKILL.md.`);
      }
      // Another task may have written it while this one waited for the arena.
      if (skillDirHash(fs, dir) !== pin.hash) {
        writeSkillDir(fs, dir, files);
        if (skillDirHash(fs, dir) !== pin.hash) throw new Error(`Skill ${pin.id} does not match its hash after writing.`);
      }
    }
    mounts.push({ name: pin.id, dir });
  }
  return mounts;
}

// Ends early, without an error, once the signal aborts.
function delay(ms, signal) {
  return wait(ms, undefined, { signal }).catch(() => {});
}

const TRANSIENT_HTTP = new Set([429, 500, 502, 503, 504]);
// About a minute of backoff; after it, an arena that answers nothing is an outage to wait out, not a failure.
const RETRY_WAITS_MS = [600, 1200, 2400, 4800, 9600, 15_000, 15_000, 15_000];
const OUTAGE_PROBE_MS = 15_000;
// A probe has to fail this often, over at least this long, before it counts as an outage.
const PROBE_MISSES = 3;
const PROBE_WINDOW_MS = 120_000;
const PROBE_RETRY_MS = 30_000;
// A failure older than this, e.g. from before a pause, starts no outage with the next one.
const PROBE_STALE_MS = 10 * 60_000;
const BILL_SWEEP_MS = 5 * 60_000;
// A live sandbox's memory reading is reused this long.
const MEMORY_USAGE_TTL_MS = 10_000;
// Less time left than this does not start an agent: the task ends as timed out.
const MIN_ATTEMPT_SEC = 60;
// A launch checkpoint that waited out an outage longer than this relaunches with a fresh deadline.
const CHECKPOINT_SLACK_MS = 30_000;
const TRANSIENT_NETWORK = new Set([
  "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH",
  "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"
]);

function transientTransportError(err) {
  if (err.name === "TimeoutError" || err.name === "AbortError") return true;
  const code = err.cause?.code ?? err.code;
  return code ? TRANSIENT_NETWORK.has(code) : err instanceof TypeError && err.message === "fetch failed";
}

class LocalDisconnect extends Error {}

async function requestJson(
  { fetch, serverUrl, token, sleep, claim, target, awaitArena }, urlPath, { method = "GET", body, keyed, replayable } = {}
) {
  const headers = {};
  if (token && urlPath.startsWith("/api/eval/runner/")) {
    headers.Authorization = `Bearer ${token}`;
    if (urlPath.startsWith("/api/eval/runner/strategies/")) headers["X-Eval-Claim"] = claim();
  }
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (keyed) headers["Idempotency-Key"] = typeof keyed === "string" ? keyed : crypto.randomUUID();

  const retryable = method === "GET" || keyed || replayable;
  const maxAttempts = retryable ? RETRY_WAITS_MS.length + 1 : 1;
  for (let attempt = 1; ; attempt++) {
    let res;
    try {
      res = await fetch(`${serverUrl}${urlPath}`, { method, body, headers, redirect: "error", signal: AbortSignal.timeout(15_000) });
      if (res.ok) return await res.json();
      const data = await res.json().catch(() => null); // Gateways can return HTML.
      throw new Error(data?.error || `HTTP ${res.status} on ${urlPath}`);
    } catch (err) {
      const transient = res && !res.ok ? TRANSIENT_HTTP.has(res.status) : transientTransportError(err);
      if (transient) err.transient = true;
      if (!transient || attempt >= maxAttempts) {
        // Once the arena answers again, a request that was safe to repeat starts over.
        if (transient && retryable && await awaitArena?.()) {
          attempt = 0;
          continue;
        }
        if (target === "local" && (transient || !res || res.ok || res.status >= 500)) {
          throw new LocalDisconnect("Lost contact with the arena.", { cause: err });
        }
        throw err;
      }
    }
    await sleep(RETRY_WAITS_MS[attempt - 1]);
  }
}

async function loadSandboxModule() {
  return import(pathToFileURL(AI_SANDBOX_INDEX).href);
}

// Per file, far above any real one: a strategy is at most 64 KiB, replays and session transcripts run to MBs.
const SANDBOX_MAX_FILE_BYTES = 2 ** 30;
// Workspace plus session history: several times a heavy session's few hundred MB, and few enough
// bytes that a dozen sandboxes at the limit fit the host's disk. The entry cap also bounds each check.
const SANDBOX_DISK_LIMIT = Object.freeze({ bytes: 2 * 2 ** 30, entries: 50_000 });

// Agents never reach the internet, whatever a sandbox default may become.
function offlineLaunch(launch) {
  return launch?.network === "llm-only" && launch.dockerNetwork === "none";
}

const utc = iso => iso.replace(/\.\d{3}Z$/, "Z");

// clock: the attempt's { startedAt, deadlineAt, resumed } with ISO times, or null without a limit.
function timeConditions(timeoutSec, clock, iterate) {
  if (!(timeoutSec > 0 && clock)) {
    return [
      `Time budget: none set. Stop once further changes no longer improve your results.`,
      `If you stop without a verified submission, the Runner registers ./strategy.js under your seat as you leave it, provided it passes validation${iterate ? " and differs from the parent" : ""}. Keep it valid at every step. Once you have submitted, only your latest submission counts: later edits count only if you submit again.`
    ];
  }
  const deadline = utc(clock.deadlineAt);
  const leftMin = Math.floor((Date.parse(clock.deadlineAt) - Date.parse(clock.startedAt)) / 60_000);
  return [
    `Time limit: ${Math.round(timeoutSec / 60)} minutes of wall-clock time for this task. ` + (clock.resumed
      ? `This session started at ${utc(clock.startedAt)}; time lost to the interruption was not counted. New deadline: ${deadline} (UTC), ${leftMin} minutes from the start of this session.`
      : `This session started at ${utc(clock.startedAt)}. Deadline: ${deadline} (UTC).`) +
      " Check the time with `date -u`.",
    `At the deadline the session is stopped and your seat key stops working. Submit a valid strategy early, then resubmit improvements: only your latest submission before the deadline counts, and edits you have not submitted do not count.`,
    `If you stop without a verified submission, including at the deadline, the Runner registers ./strategy.js under your seat as it was at the deadline, provided it passes validation${iterate ? " and differs from the parent" : ""}. A file changed after the deadline is not registered, so keep it valid at every step.`
  ];
}

const gib = (bytes) => `${bytes / 2 ** 30} GiB`;

// The sandbox stops at these limits and the Runner then registers no draft, so the agent must know them.
export function diskCondition() {
  return `Disk: the workspace and session history must stay under ${gib(SANDBOX_DISK_LIMIT.bytes)} and ` +
    `${SANDBOX_DISK_LIMIT.entries.toLocaleString("en-US")} files, with no file over ${gib(SANDBOX_MAX_FILE_BYTES)}. ` +
    `Past that the sandbox stops and no draft is registered, so keep replay and log output small.`;
}

// The Runner registers ./strategy.js itself when an agent stops without a verified submission.
function runConditions(timeoutSec, reference, iterate, clock) {
  return [
    ...timeConditions(timeoutSec, clock, iterate),
    diskCondition(),
    `The sandbox has no internet. The arena API below is local to this seat; the guide lists what it allows.`,
    ...(reference
      ? [`./reference/ (read-only) holds the official game rules, match driver, types, limits and ranking code, sample maps and a local match runner for unlimited local games; start with ./reference/README.md.`]
      : [])
  ];
}

// Two kinds, initial and iteration, and no round number: the server stamps name, guide and lineage from the seat.
export function buildHeadlessPrompt({
  serverUrl,
  envId,
  variant,
  round,
  promptVersion,
  parentStrategyId,
  prevTournamentId,
  timeoutSec = 0,
  parentBytes = null,
  reference = false,
  clock = null
}) {
  const envApi = `${serverUrl}/api/env/${envId}`;
  const iterate = round > 1;
  // An operator may switch the active guide after the Runner assigns promptVersion.
  const guideUrl = `${envApi}/prompts/${encodeURIComponent(promptVersion)}?format=text`;
  return [
    `NON-INTERACTIVE HEADLESS BENCHMARK RUN (${iterate ? "Iteration" : "Initial Development"}).`,
    `Do not ask questions or wait for confirmation; work autonomously.`,
    ...runConditions(timeoutSec, reference, iterate, clock),
    ``,
    ...(iterate
      ? [
        `[Iteration Context]`,
        `- Parent strategy ID: ${parentStrategyId}${parentBytes == null ? "" : ` (${parentBytes} bytes; the guide states the size limit)`}. ./strategy.js starts as its code and ./prev-strategy.js is a read-only copy.`,
        `- Latest feedback tournament, which seated your parent: GET ${envApi}/tournaments/${prevTournamentId} for standings, matrix and matches.`,
        `- Parent analysis: GET ${envApi}/strategies/${parentStrategyId}/analysis?tournamentId=${prevTournamentId}`,
        `- Replays: GET ${envApi}/matches/<MATCH_ID>. Tournament and replay JSON is large: summarize it with a script instead of printing it.`,
        `- Your submission is scored like any other strategy, against the whole field (see the guide's Goal).`,
        ``
      ]
      : []),
    `[Required Steps]`,
    `1. Read the assigned guide${iterate ? " and keep to this revision even if the analysis links to a newer guide" : ""}: curl -fsS '${guideUrl}'`,
    `2. ${iterate ? "Improve" : `Write your ${variant === "tactical-fog" ? "decideSquad" : "decide"} strategy in`} ./strategy.js.`,
    `3. Validate via POST ${envApi}/strategies/validate (gameVariant="${variant}") until report.valid === true.`,
    `4. Submit via POST ${envApi}/strategies with this JSON body, then print receipt.id. The server records this seat's assigned identity${iterate ? " and lineage" : ""}.`,
    `   - gameVariant: "${variant}"`,
    `   - code: full contents of ./strategy.js`,
    `   - description: concise summary of your algorithm`,
    ...(iterate ? [`   - iterationNotes: what you changed and why`] : [])
  ].join("\n");
}

// Neutral on purpose, about the cause too: an interruption must not change the task, its rules or its pace.
export function resumeNotice(history) {
  return `Your previous session was interrupted. ` +
    `Your workspace${history ? " and session history are" : " is"} preserved. Continue the same task under the same rules.`;
}

class ProbeHealth {
  constructor(now) {
    this.now = now;
    this.runs = new Map();
  }

  ok(key) {
    this.runs.delete(key);
  }

  // Records a failed probe; true once failures have repeated for long enough to call it an outage.
  miss(key) {
    const now = this.now();
    const prior = this.runs.get(key);
    const run = prior && now - prior.last <= PROBE_STALE_MS ? prior : { count: 0, since: now };
    run.count++;
    run.last = now;
    this.runs.set(key, run);
    return run.count >= PROBE_MISSES && now - run.since >= PROBE_WINDOW_MS;
  }
}

// Seeded Fisher-Yates (mulberry32); seed 0 keeps competitor order.
export function dispatchOrder(tasks, seed) {
  const order = [...tasks];
  let state = seed >>> 0;
  const random = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  for (let i = order.length - 1; seed && i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  return order;
}

// Host memory kept free for the Runner, the arena and the OS on top of the sandboxes' limits.
export function memoryReserveGb(raw) {
  const gb = raw === undefined || raw === "" ? 2 : Number(raw);
  return Number.isFinite(gb) && gb >= 0 ? gb : 2;
}

// Free space each sandbox's disks must keep, the backstop for writes no walk sees (an unlinked open file);
// 0 GB turns it off. Extra paths name filesystems that back the watched ones, such as /mnt/c under WSL.
export function diskFloor(minFreeGb, paths, statfs = nodeFs.statfsSync) {
  const gb = minFreeGb === undefined || minFreeGb === "" ? 5 : Number(minFreeGb);
  const freeSpacePaths = String(paths ?? "").split(",").map(p => p.trim()).filter(Boolean);
  for (const p of freeSpacePaths) {
    if (!path.isAbsolute(p)) throw new Error(`EVAL_FREE_SPACE_PATHS lists ${JSON.stringify(p)}, not an absolute path.`);
    try {
      statfs(p);
    } catch (err) {
      throw new Error(`EVAL_FREE_SPACE_PATHS: cannot read the free space of ${p} (${err.code ?? err.message}).`);
    }
  }
  return { minFreeBytes: Math.round((Number.isFinite(gb) && gb >= 0 ? gb : 5) * 2 ** 30), freeSpacePaths };
}

// The host's memory and the kernel's estimate of what is available without swapping (Linux, WSL).
// Unknown values are null, which leaves launches ungated.
export function readMemInfo(fs = nodeFs) {
  let text = "";
  try {
    text = fs.readFileSync("/proc/meminfo", "utf8");
  } catch {}
  const gb = (key) => {
    const kb = Number(new RegExp(`^${key}:\\s+(\\d+) kB$`, "m").exec(text)?.[1]);
    return kb > 0 ? kb / 1024 ** 2 : null;
  };
  return { totalGb: gb("MemTotal"), availableGb: gb("MemAvailable") };
}

// MemAvailable already excludes what live sandboxes use, so each adds only the headroom it may still take.
// A sandbox whose use is unknown counts at its full limit.
export function memoryNeededGb(memoryGb, reserveGb, live) {
  let neededGb = memoryGb + reserveGb;
  for (const { limitGb, usedGb } of live) neededGb += usedGb == null ? limitGb : Math.max(0, limitGb - usedGb);
  return neededGb;
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

// Linux: after a reboot, the PID in an old lock may belong to an unrelated process.
function readBootId(fs) {
  try {
    return fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  } catch {
    return "";
  }
}

// One Runner process per workspace root: two would resume the same seats into the same folders.
export function lockWorkspace(fs, root, { pid = process.pid, alive = processAlive, boot = readBootId(fs) } = {}) {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const file = path.join(root, ".runner.lock");
  for (let tries = 0; tries < 2; tries++) {
    try {
      fs.writeFileSync(file, `${pid}${boot ? ` ${boot}` : ""}\n`, { flag: "wx", mode: 0o600 });
      return () => {
        try {
          if (Number.parseInt(fs.readFileSync(file, "utf8"), 10) === pid) fs.rmSync(file, { force: true });
        } catch {}
      };
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
    }
    let holder;
    let holderBoot;
    try {
      const [first, second] = fs.readFileSync(file, "utf8").trim().split(/\s+/);
      holder = Number.parseInt(first, 10);
      holderBoot = second;
    } catch (err) {
      if (err.code === "ENOENT") continue;
      throw err;
    }
    const sameBoot = !holderBoot || !boot || holderBoot === boot;
    // An unreadable lock may be a peer still writing its PID.
    if (!Number.isSafeInteger(holder) || holder <= 0 || (holder !== pid && sameBoot && alive(holder))) {
      throw new Error(`Another Runner${holder > 0 ? ` (pid ${holder})` : ""} is using ${root}. ` +
        `Stop it first; delete ${file} only if no Runner is running.`);
    }
    fs.rmSync(file, { force: true });
  }
  throw new Error(`Cannot lock ${root}.`);
}

async function runPool(items, limit, fn, onFailure) {
  let idx = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (idx < items.length) {
      const cur = items[idx++];
      try {
        await fn(cur);
      } catch (err) {
        // Stop dispatch immediately, but wait for every live sandbox to account for its spend.
        idx = items.length;
        onFailure(err);
      }
    }
  });
  await Promise.all(workers);
}

function isTerminal(status) {
  return status === "cancelled" || status === "failed" || status === "completed";
}

class StateWriteError extends Error {}

// Keys name workspace folders: "." or ".." would mount the experiment root into one sandbox.
const COMPETITOR_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

async function waitForTournament(apiJson, sleep, envId, tournamentId, halted) {
  while (true) {
    await sleep(3000);
    if (halted()) return {};
    // The match list grows with entries squared; progress needs only the summary.
    const { tournament } = await apiJson(`/api/env/${envId}/tournaments/${tournamentId}?matches=0`);
    const { experiment } = await apiJson(`/api/env/${envId}/eval`);
    if (isTerminal(experiment.status) || experiment.status === "pausing" || experiment.status === "paused") {
      return { experiment };
    }
    if (isTerminal(tournament.status)) return { tournament };
  }
}

const PARKED = new Set(["queued", "paused", "awaiting_budget", "awaiting_provider"]);

async function executeExperiment(exp, runner) {
  const { sandbox: sandboxMod, apiJson, serverUrl, workspaceRoot, fs, sleep, now, logger } = runner;
  const timestamp = (ms = now()) => new Date(ms).toISOString();
  // The pool drained every sandbox of the previous experiment before it returned.
  runner.live = new Set();
  let terminal = false;
  let failure = null;
  const pause = new AbortController();
  // This Runner can no longer record state for the claim: its sandboxes would spend outside it.
  const lost = new AbortController();
  const shutdown = runner.shutdown.signal;
  const halting = AbortSignal.any([pause.signal, shutdown, lost.signal]);
  const halted = () => halting.aborted;
  // A retry interval never delays a stop.
  const nap = ms => sleep(ms, halting);
  const fail = (err) => {
    if (err === failure) return;
    if (terminal) logger.error(`[eval-runner] Error while stopping ${exp.id}:`, err);
    else failure = err;
    terminal = true;
    lost.abort();
  };
  const cpuControls = new Set();
  let cpuUpdates = Promise.resolve();
  const applyCpuLimit = () => {
    const { sandboxCpus, cpuRevision } = exp;
    cpuUpdates = cpuUpdates.then(async () => {
      if (terminal || pause.signal.aborted || cpuRevision !== exp.cpuRevision) return;
      const results = await Promise.allSettled([...cpuControls].map(update => update(sandboxCpus)));
      if (terminal || cpuRevision !== exp.cpuRevision || exp.status !== "running") return;
      exp.cpuStatus = results.some(r => r.status === "rejected") ? "failed" : "applied";
      if (exp.cpuStatus === "failed") logger.error("[eval-runner] Could not update all live CPU limits.");
      await pushState();
    }).catch(err => logger.error("[eval-runner] CPU update failed:", err.message));
    return cpuUpdates;
  };
  const budget = createExperimentBudget(exp);
  let interruptedDuringRun = false;
  const observe = (experiment) => {
    // Requeued or parked by the server, or taken by another Runner: stop at once and leave its state alone.
    if (experiment?.claimLost || (PARKED.has(experiment?.status) && experiment.status !== exp.status)) {
      if (!terminal) {
        exp.status = experiment.claimLost ? "failed" : experiment.status;
        exp.errorMessage = experiment.errorMessage ?? null;
      }
      terminal = true;
      lost.abort();
      return;
    }
    if (experiment?.status === "pausing") pause.abort();
    if (isTerminal(experiment?.status)) {
      // Stop live agents too: a cancelled experiment must not keep spending. Bills still settle below.
      pause.abort();
      if (experiment.status === "failed" && exp.rounds.some(r => r.tasks.some(t => t.status === "coding"))) {
        interruptedDuringRun = true;
      }
      terminal = true;
      exp.status = experiment.status;
      exp.errorMessage = experiment.errorMessage ?? null;
    } else if (experiment?.status === "running" && experiment.cpuRevision > (exp.cpuRevision ?? 0)) {
      exp.cpuRevision = experiment.cpuRevision;
      exp.sandboxCpus = experiment.sandboxCpus;
      exp.cpuStatus = "pending";
      return applyCpuLimit();
    }
  };
  runner.observeActive = observe;

  const postState = async () => {
    // Shows the effective parallelism next to concurrency, e.g. while the memory gate holds launches.
    exp.liveSandboxes = runner.live.size;
    try {
      const res = await apiJson(`/api/eval/runner/${exp.id}/state`, {
        method: "POST",
        replayable: true,
        body: JSON.stringify({ experiment: exp })
      });
      observe(res.experiment);
    } catch (err) {
      if (err instanceof LocalDisconnect) throw err;
      throw new StateWriteError(`State update failed: ${err.message}`, { cause: err });
    }
  };

  // Take each snapshot at the head of the queue, after seeing the previous acknowledgement.
  let writes = Promise.resolve();
  const pushState = () => {
    writes = writes.then(() => terminal ? undefined : postState()).catch(err => {
      fail(err);
      throw err;
    });
    return writes;
  };
  // A clean stop hands the claim back now instead of letting it expire into an automatic resume.
  const release = () => {
    writes = writes.then(async () => {
      try {
        const res = await apiJson(`/api/eval/runner/${exp.id}/release`, {
          method: "POST",
          replayable: true,
          body: JSON.stringify({ experiment: exp })
        });
        exp.status = res.experiment?.status ?? exp.status;
        // No longer this Runner's claim: a late heartbeat must not relabel it.
        terminal = true;
      } catch (err) {
        // Unreleased, the claim expires after the grace like any silent one; never report it failed.
        if (err instanceof LocalDisconnect) throw err;
        throw new StateWriteError(`Release failed: ${err.message}`, { cause: err });
      }
    });
    return writes;
  };

  const envApi = `/api/env/${exp.envId}`;
  const expRoot = path.join(workspaceRoot, exp.id);
  fs.mkdirSync(expRoot, { recursive: true });
  // The only directory mounted into a sandbox is its workDir. Receipts must stay outside it.
  const bills = path.join(workspaceRoot, ".metering");
  fs.mkdirSync(bills, { recursive: true, mode: 0o700 });
  const receiptPath = id => path.join(bills, `${id}.json`);
  const readBill = id => {
    if (!/^[0-9a-f-]{36}$/.test(id) || !fs.existsSync(receiptPath(id))) return null;
    try {
      return JSON.parse(fs.readFileSync(receiptPath(id), "utf8"));
    } catch (err) {
      logger.error("[eval-runner] Incomplete host billing receipt:", err.message);
      return null;
    }
  };
  // Settle every interrupted attempt before running the budget gate, even for already accepted strategies.
  const tasks = exp.rounds.flatMap(round => round.tasks);
  const pending = tasks.filter(task => task.retryPending && task.pendingBill);
  for (const task of pending) {
    const bill = task.pendingBill;
    const summary = readSettlement(fs, bills, bill.id, logger);
    if (leftDraft(summary) && !exp.unavailableModels?.includes(task.model)) task.fallbackPending = true;
    task.attempts = bill.attempt;
    task.costIncomplete = bill.priorIncomplete || !summary;
    const settled = settleAttempt(task, budget.startTask(bill.observedUsd), summary);
    if (summary) delete task.costPending;
    const record = task.attemptLog?.find(a => a.attempt === bill.attempt);
    if (!record) continue;
    // A receipt means the CLI ended before its Runner did: its own duration beats the server's estimate.
    if (Number.isFinite(summary?.durationMs) && typeof summary.exitCode === "number") {
      closeAttempt(task, record, Date.parse(record.startedAt) + summary.durationMs, summary.exitCode, attemptEnd(summary));
    } else if (!record.endedAt) {
      closeAttempt(task, record, Date.parse(record.startedAt), null, "interrupted");
    }
    record.costUsd = settled.usd;
    if (settled.incomplete) record.costIncomplete = true;
  }
  if (pending.length) {
    exp.costIncomplete = tasks.some(task => task.costIncomplete || task.costPending);
    await pushState();
  }

  // The server pins guides at creation; experiments created before pinning fall back to the active guide.
  let guides = exp.promptVersions;
  if (!guides) {
    const spec = await apiJson(`${envApi}/games/${exp.gameVariant}/spec`);
    guides = { initial: spec.activePromptVersion, iterate: spec.activeIteratePromptVersion };
    logger.error(`[eval-runner] ${exp.id} has no pinned guide revisions; using the active guides for unstarted tasks.`);
  }

  let prevTournament = null;

  for (let rIdx = 0; rIdx < exp.rounds.length; rIdx++) {
    if (terminal) break;
    const roundObj = exp.rounds[rIdx];
    if (roundObj.status === "completed") continue;
    if (rIdx > 0 && !prevTournament) {
      const previousId = exp.rounds[rIdx - 1].tournamentId;
      const { tournament } = await apiJson(`${envApi}/tournaments/${previousId}?matches=0`);
      if (tournament?.id !== previousId || tournament.status !== "completed") {
        throw new Error("Cannot resume without the completed previous tournament.");
      }
      prevTournament = tournament;
    }
    const round = roundObj.round;
    exp.currentRound = round;
    roundObj.status = "coding";
    roundObj.startedAt ??= timestamp();
    // With fewer slots than competitors the same seats would always start first.
    if (exp.concurrency < roundObj.tasks.length) roundObj.dispatchSeed ??= runner.dispatchSeed();
    await pushState();
    if (terminal) break;

    const rivalsFromPrev = prevTournament
      ? prevTournament.standings.map((s) => s.strategyId)
      : [];

    // Execute all competitor sandboxes in this round with configured concurrency
    const shuffled = dispatchOrder(roundObj.tasks, roundObj.dispatchSeed).filter(task => task.status === "queued");
    // A half-done agent resumes before fresh launches take the slots; each group keeps the seeded order.
    const queued = [...shuffled.filter(task => task.retryPending), ...shuffled.filter(task => !task.retryPending)];
    const pairOf = task => `${task.cli}${task.harnessProfile ? ` [${task.harnessProfile}]` : ""}` +
      `${(task.skills ?? []).map(s => ` +${s.id}`).join("")} / ${task.model}`;
    const unavailable = new Set();
    const blocked = task => unavailable.has(pairOf(task));
    // Only new launches of this harness and model stop; running sandboxes and other pairs carry on.
    const pauseProvider = (task, missing = "model") => {
      if (terminal || blocked(task)) return;
      unavailable.add(pairOf(task));
      if (missing === "profile" && task.harnessProfile) {
        exp.unavailableProfiles = [...new Set([...(exp.unavailableProfiles ?? []), task.harnessProfile])];
      } else if (missing === "skills") {
        exp.unavailableSkills = [...new Set([...(exp.unavailableSkills ?? []), task.cli])];
      } else {
        exp.unavailableModels = [...new Set([...(exp.unavailableModels ?? []), task.model])];
      }
      logger.error(`[eval-runner] ${pairOf(task)} stayed unavailable; its tasks wait for a manual resume.`);
      // Record the pause even if the runner restarts while other processes are draining.
      void pushState().catch(() => {});
    };
    // Shows why a task waits, until it launches or requeues.
    const holding = new Set();
    const hold = async (task, reason) => {
      if (holding.has(task) && task.summary === reason) return;
      holding.add(task);
      task.summary = reason;
      logger.error(`[eval-runner] ${task.strategyName}: ${reason}`);
      await pushState();
    };
    const unhold = task => {
      if (holding.delete(task)) task.summary = "";
    };
    const providerReady = async (task) => {
      const pair = pairOf(task);
      for (;;) {
        if (terminal || halted()) return false;
        const profileReady = !task.harnessProfile || (runner.piCatalog?.imageId === exp.piCatalog.imageId &&
          runner.piCatalog.profiles.includes(task.harnessProfile));
        const skillsReady = !task.skills?.length || runner.skillClis.includes(task.cli);
        if (profileReady && skillsReady && runner.clis.includes(task.cli) && runner.modelClis[task.model]?.includes(task.cli)) {
          runner.health.ok(pair);
          return true;
        }
        if (runner.health.miss(pair)) {
          pauseProvider(task, !profileReady ? "profile" : !skillsReady ? "skills" : "model");
          return false;
        }
        await hold(task, `Waiting for ${pair}: missing from the Runner's catalog or images. Retrying before parking.`);
        await nap(PROBE_RETRY_MS);
        await runner.refreshCapabilities();
      }
    };
    // Experiments from before the setting keep the sandbox's earlier 2 GB default.
    const memoryGb = exp.sandboxMemoryGb ?? 2;
    const readLiveUsage = () => Promise.all([...runner.live].map(async (slot) => {
      if (!slot.read || now() - slot.readAt < MEMORY_USAGE_TTL_MS) return;
      slot.readAt = now();
      const bytes = await slot.read().catch(() => null);
      slot.usedGb = Number.isFinite(bytes) && bytes >= 0 ? bytes / 2 ** 30 : null;
    }));
    const gb = (n) => Number(n.toFixed(1));
    // The check and the slot are taken in one synchronous step, so parallel launches never pass it together.
    const reserveMemory = async (task) => {
      for (;;) {
        if (terminal || halted()) return null;
        await readLiveUsage();
        if (terminal || halted()) return null;
        const { totalGb, availableGb } = runner.memInfo();
        const reserveGb = runner.memoryReserveGb;
        const live = [...runner.live];
        const neededGb = memoryNeededGb(memoryGb, reserveGb, live);
        if (totalGb != null && memoryGb + reserveGb > totalGb) {
          await hold(task, `Never fits on this host: ${memoryGb} GB per sandbox + ${reserveGb} GB reserve is more than its ` +
            `${gb(totalGb)} GB of memory. Cancel, or give the host more memory and restart the Runner.`);
        } else if (availableGb == null || availableGb >= neededGb) {
          const slot = { limitGb: memoryGb, read: null, usedGb: null, readAt: -Infinity };
          runner.live.add(slot);
          return slot;
        } else {
          const headroom = live.length ? ` + ${gb(neededGb - memoryGb - reserveGb)} GB headroom of ${live.length} running` : "";
          await hold(task, `Waiting for host memory: needs ${gb(neededGb)} GB (${memoryGb} GB + ${reserveGb} GB reserve` +
            `${headroom}), ${availableGb.toFixed(1)} GB available.`);
        }
        await nap(PROBE_RETRY_MS);
      }
    };
    if (queued.length && !halted()) await runner.refreshCapabilities();
    await runPool(queued, exp.concurrency, async (task) => {
      if (terminal || halted() || blocked(task)) return;
      if (!COMPETITOR_KEY_RE.test(task.competitorKey)) {
        task.status = "failed";
        task.error = `Invalid competitor key ${JSON.stringify(task.competitorKey)}: not a plain folder name.`;
        task.costUsd = 0;
        await pushState();
        return;
      }

      // A carried seat alone isn't an iteration: require this competitor's last round submission.
      const parent = exp.rounds[rIdx - 1]?.tasks.find((t) =>
        t.competitorKey === task.competitorKey && t.round === round - 1 && t.status === "submitted"
      );
      if (round > 1 && (!parent?.strategyId || !(prevTournament?.strategyIds ?? rivalsFromPrev).includes(parent.strategyId))) {
        task.status = "failed";
        task.error = "No parent strategy from previous round to iterate from.";
        task.costUsd = 0;
        await pushState();
        return;
      }

      // A resumed task may only need to reconcile an earlier submission, which costs nothing.
      if (budget.exhausted() && !task.retryPending) return;
      task.parentStrategyId = parent?.strategyId ?? null;
      // Competitors, retries and resumes keep the revision assigned before the first launch.
      const promptVersion = task.promptVersion ??= round === 1 ? guides.initial : guides.iterate;
      const retrying = Boolean(task.retryPending);

      const workDir = path.join(expRoot, `round-${round}`, task.competitorKey);
      fs.mkdirSync(workDir, { recursive: true });
      const historyDir = runner.historyRoot && ["claude", "codex", "copilot", "pi"].includes(task.cli)
        ? path.join(runner.historyRoot, crypto.createHash("sha256")
            .update(JSON.stringify([exp.id, round, task.competitorKey, task.cli, task.model])).digest("hex"))
        : "";
      const rootPath = path.join(workDir, "strategy.js");
      let parentCode = null;
      if (task.parentStrategyId) {
        try {
          const { id, code } = await apiJson(`/api/eval/runner/strategies/${task.parentStrategyId}/code`);
          if (terminal) return;
          if (id !== task.parentStrategyId || typeof code !== "string" || !code.trim()) {
            throw new Error("Missing or mismatched registered strategy code.");
          }
          // A pending retry continues from its kept workspace draft.
          if (!retrying || !fs.existsSync(rootPath)) writeSafeFile(fs, rootPath, code);
          writeReadOnly(fs, path.join(workDir, "prev-strategy.js"), code);
          parentCode = code;
        } catch (err) {
          // A server outage is not a missing parent.
          if (err.transient || err instanceof LocalDisconnect) throw err;
          delete task.retryPending;
          task.status = "failed";
          task.costUsd ??= 0;
          task.error = `Cannot seed parent ${task.parentStrategyId}: ${err.message}`;
          task.finishedAt = timestamp();
          await pushState();
          return;
        }
      }
      // Optional: without it the agent still has the guide and the online endpoints.
      try {
        task.referenceHash = await writeReference(fs, apiJson, envApi, exp.gameVariant, workDir);
      } catch (err) {
        if (err instanceof LocalDisconnect) throw err;
        delete task.referenceHash;
        logger.error(`[eval-runner] No engine reference for ${task.strategyName}:`, err.message);
      }
      if (terminal) return;
      // Host-only, like the bills: the agent could plant a symlink at any path inside its workspace.
      const logDir = path.join(workspaceRoot, ".agent-logs", exp.id, `round-${round}`);
      const logOutPath = path.join(logDir, `${task.competitorKey}.log`);
      const listPath = `${envApi}/games/${exp.gameVariant}/strategies`;
      const expected = {
        envId: exp.envId,
        gameVariant: exp.gameVariant,
        name: task.strategyName,
        model: task.model,
        agentHarness: task.cli,
        promptVersion,
        parentStrategyId: task.parentStrategyId,
        iterationRound: round,
        basedOnTournamentId: prevTournament?.id ?? null
      };
      // Only this task's seats can submit for it: a namesake from anyone else never counts.
      const reconcile = async () => {
        const { strategies } = await apiJson(listPath);
        // The latest submission wins, including a resubmission of an earlier record.
        const own = strategies.filter((s) => s.seatId && task.seatIds?.includes(s.seatId))
          .sort((a, b) => String(b.submittedAt ?? b.createdAt).localeCompare(String(a.submittedAt ?? a.createdAt)));
        task.submissionCount = own.length;
        if (own.length) {
          task.firstSubmittedAt = String(own.at(-1).submittedAt ?? own.at(-1).createdAt);
          task.lastSubmittedAt = String(own[0].submittedAt ?? own[0].createdAt);
        }
        const verified = own.filter((s) => !receiptMismatch(s, expected));
        if (verified.length) return { receipt: verified[0] };
        const rejected = own.map((s) => `${s.id} (${receiptMismatch(s, expected)})`);
        if (rejected.length) logger.error(`[eval-runner] Ignoring mismatched submissions: ${rejected.join("; ")}`);
        return { rejected };
      };
      const openSeat = async (attempt, expiresAt) => {
        const res = await apiJson(`/api/eval/runner/${exp.id}/seats`, {
          method: "POST",
          replayable: true,
          body: JSON.stringify({
            runnerId: runner.runnerId, claimGeneration: exp.claimGeneration, round,
            competitorKey: task.competitorKey, attempt, promptVersion, expiresAt
          })
        });
        if (!res.seat) {
          observe(res.experiment);
          return null;
        }
        task.seatIds = [...new Set([...(task.seatIds ?? []), res.seat.id])];
        return res;
      };
      // The server already revoked the seats of an experiment that stopped running.
      const closeSeat = (seat) => seat && exp.status === "running" && apiJson(
        `/api/eval/runner/${exp.id}/seats/${seat.seat.id}/revoke`, {
          method: "POST", replayable: true,
          body: JSON.stringify({ runnerId: runner.runnerId, claimGeneration: exp.claimGeneration })
        }
      ).catch(err => logger.error(`[eval-runner] Could not revoke seat ${seat.seat.id}:`, err.message));
      // A draft from before seats existed relaunches in its workspace instead of registering without one.
      if (!task.seatIds?.length) delete task.fallbackPending;
      // Every attempt shares the one time limit; time between attempts is not counted.
      const limitSec = exp.timeoutSec > 0 ? exp.timeoutSec : 0;
      const timeLeftSec = () => limitSec - (task.durationSec ?? 0);
      const timeUp = () => limitSec > 0 && timeLeftSec() < MIN_ATTEMPT_SEC;
      let found = retrying ? await reconcile() : {};
      if (terminal || (!found.receipt && (halted() || blocked(task) ||
          (!task.fallbackPending && !timeUp() && budget.exhausted())))) return;

      const promptFor = (clock) => buildHeadlessPrompt({
        serverUrl,
        envId: exp.envId,
        variant: exp.gameVariant,
        round,
        task,
        promptVersion,
        parentStrategyId: task.parentStrategyId,
        prevTournamentId: prevTournament?.id || "",
        prevTournamentName: prevTournament?.name || "",
        rivals: rivalsFromPrev,
        timeoutSec: exp.timeoutSec,
        parentBytes: parentCode == null ? null : Buffer.byteLength(parentCode, "utf8"),
        reference: Boolean(task.referenceHash),
        clock
      });

      delete task.runningSince;
      let last = { runResult: null, thrown: null };
      const requeue = async () => {
        delete task.pendingBill;
        delete task.runningSince;
        unhold(task);
        task.status = "queued";
        if (task.attempts) {
          task.retryPending = true;
          task.summary = pause.signal.aborted
            ? "Paused by operator. Workspace kept for resume."
            : shutdown.aborted
              ? "Interrupted by a runner shutdown. Workspace kept for resume."
              : lost.signal.aborted
                ? "Interrupted: this Runner lost its claim. Workspace kept for resume."
                : blocked(task)
                  ? "Provider unavailable. Workspace kept for manual resume."
                  : `Retry pending after transient failure on attempt ${task.attempts}; resumes after a budget top-up.`;
        } else if (blocked(task)) {
          task.summary = `${pairOf(task)} unavailable. Waits for a manual resume.`;
        }
        await pushState();
        if (terminal && !task.startedAt && task.costUsd == null) task.costUsd = 0;
      };

      // Never launch a skill seat without exactly its skills; a server serving other content parks the arm.
      let skills = [];
      if (task.skills?.length && !found.receipt && !task.fallbackPending) {
        try {
          skills = await mountSkills(fs, apiJson, path.join(workspaceRoot, ".eval-skills"), task.skills);
        } catch (err) {
          if (err.transient || err instanceof LocalDisconnect) throw err;
          if (err.code === "SKILL_PIN_MISMATCH") {
            logger.error(`[eval-runner] ${task.strategyName}: ${err.message}`);
            pauseProvider(task, "skills");
            return requeue();
          }
          delete task.retryPending;
          task.status = "failed";
          task.costUsd ??= 0;
          task.error = `Cannot mount the competitor's skills: ${err.message}`;
          task.finishedAt = timestamp();
          await pushState();
          return;
        }
        if (terminal) return;
      }

      while (!found.receipt && !task.fallbackPending) {
        if (terminal) {
          if (!task.startedAt && task.costUsd == null) task.costUsd = 0;
          return;
        }
        // Nothing left of the time limit: no launch, and the draft is registered as at the deadline.
        if (!halted() && timeUp()) {
          last = { runResult: { timedOut: true }, thrown: null };
          break;
        }
        // Recheck at the launch boundary: a peer may have settled a bill during setup or backoff.
        if (halted() || blocked(task) || budget.exhausted()) return requeue();
        // A task waiting here stays queued, so recovery never takes the wait for an interrupted launch.
        if (!(await providerReady(task))) return requeue();
        const slot = await reserveMemory(task);
        if (!slot) return requeue();
        const freeMemory = () => runner.live.delete(slot);
        unhold(task);
        task.status = "coding";
        const attempt = (task.attempts ?? 0) + 1;
        const pendingBill = task.pendingBill = {
          id: crypto.randomUUID(), attempt, observedUsd: 0, priorIncomplete: Boolean(task.costIncomplete)
        };
        const summaryOut = receiptPath(pendingBill.id);
        const record = {
          attempt, startedAt: null, endedAt: null, activeSec: null, costUsd: null, exitCode: null, reason: null
        };
        (task.attemptLog ??= []).push(record);
        const firstStart = !task.startedAt;
        // Stamped again after the launch checkpoint: an outage waited out there is not agent time.
        const stampStart = () => {
          record.startedAt = timestamp();
          if (firstStart) task.startedAt = record.startedAt;
          // Lets the UI tick a live duration; earlier attempts count, as in durationSec.
          task.runningSince = timestamp(Date.parse(record.startedAt) - (task.durationSec ?? 0) * 1000);
        };
        stampStart();
        task.attempts = attempt;
        const retried = Boolean(task.retryPending);
        const priorDeadline = task.deadlineAt;
        // Nothing ran: the launch leaves no attempt behind.
        const unlaunch = () => {
          task.attemptLog.pop();
          if (priorDeadline) task.deadlineAt = priorDeadline;
          else delete task.deadlineAt;
          if (firstStart) delete task.startedAt;
          if (attempt > 1) task.attempts = attempt - 1;
          else delete task.attempts;
          // Still a resume: a restart must not take its kept workspace for a fresh one.
          if (retried || attempt > 1) task.retryPending = true;
          delete task.pendingBill;
          delete task.runningSince;
        };
        let seat = null;
        // The seat expires at the deadline, so the server refuses the agent's late submissions.
        const checkpointMs = now();
        const deadlineMs = limitSec ? Math.floor((checkpointMs + timeLeftSec() * 1000) / 1000) * 1000 : null;
        if (deadlineMs) record.deadlineAt = task.deadlineAt = timestamp(deadlineMs);
        try {
          // The journal exists before the checkpoint names it, so a kill before the first charge still settles.
          fs.appendFileSync(`${summaryOut}.charges`, "", { mode: 0o600 });
          // Checkpointed with the launch, so a restart still recognizes this attempt's submissions and bill.
          seat = await openSeat(attempt, record.deadlineAt);
          await pushState();
        } catch (err) {
          freeMemory();
          unlaunch();
          await closeSeat(seat);
          throw err;
        }
        if (terminal || !seat || halted() || blocked(task) || budget.exhausted()) {
          freeMemory();
          unlaunch();
          await closeSeat(seat);
          if (!terminal) return requeue();
          task.costUsd ??= 0;
          return;
        }
        if (deadlineMs && now() - checkpointMs > CHECKPOINT_SLACK_MS) {
          freeMemory();
          unlaunch();
          await closeSeat(seat);
          continue;
        }
        if (task.retryPending) task.summary = "";
        delete task.retryPending;
        stampStart();
        const prompt = promptFor(deadlineMs && { startedAt: record.startedAt, deadlineAt: record.deadlineAt, resumed: attempt > 1 });
        const billing = budget.startTask();
        const log = agentLog(fs, logOutPath, logger);
        log.start(record, task);
        let runResult = null;
        let thrown = null;
        let declined = null;
        let refused = null;
        let endedMs = null;
        try {
          const cpus = exp.sandboxCpus ?? 2;
          // No network: the model is reached through the proxy socket and the arena through the seat's socket.
          const arena = { origin: serverUrl, envId: exp.envId, key: seat.key, fetch: runner.fetch };
          runResult = await withSeatApi(arena, api => sandboxMod.runSandbox({
            cpus,
            // Swap stays off at the limit, and a host short of memory kills a sandbox first.
            memory: `${memoryGb}g`,
            onOutput: log.write,
            onMemoryProbe(read) {
              slot.read = read;
              return () => { slot.read = null; };
            },
            onCpuControl(update) {
              cpuControls.add(update);
              // An operator may have changed the limit during proxy initialization.
              if (cpus !== (exp.sandboxCpus ?? 2)) void applyCpuLimit();
              return () => cpuControls.delete(update);
            },
            onInferenceCost(usd) {
              billing.onInferenceCost(usd);
              if (Number.isFinite(usd) && usd >= 0) {
                pendingBill.observedUsd += usd;
                fs.appendFileSync(`${summaryOut}.charges`, `${usd}\n`, { mode: 0o600, flush: true });
              }
            },
            signal: halting,
            cli: task.cli,
            model: task.model,
            allowedModels: [task.model],
            reasoningEffort: task.reasoningEffort,
            ...(task.harnessProfile && { harnessProfile: task.harnessProfile, profileImageId: exp.piCatalog.imageId }),
            ...(skills.length && { skills }),
            allowAll: true,
            network: "llm-only",
            seatSocketPath: api.socketPath,
            maxFileSize: SANDBOX_MAX_FILE_BYTES,
            diskLimit: runner.diskLimit,
            workspace: workDir,
            historyDir,
            resumeHistory: Boolean(historyDir && (retrying || attempt > 1)),
            // The CLI's own session record next to this attempt's log, with credentials redacted by the sandbox.
            transcriptOut: path.join(logDir, `${task.competitorKey}.attempt-${attempt}.jsonl`),
            tags: ["tank-arena", `eval:${exp.id}`, `round:${round}`],
            summaryOut,
            // Never 0, which the sandbox reads as no limit.
            timeoutSec: deadlineMs ? Math.max(1, (deadlineMs - now()) / 1000) : 0,
            captureOutput: true,
            quiet: true,
            prompt: api.localize(attempt === 1 ? prompt : `${resumeNotice(Boolean(historyDir))}\n\n${prompt}`),
            // Final gate after async proxy setup, immediately before the container starts with this network.
            shouldLaunch: (launch) => {
              if (!offlineLaunch(launch)) {
                throw Object.assign(new Error(`Refused to launch ${pairOf(task)}: Auto Eval needs an llm-only sandbox, ` +
                  `and this one reported ${JSON.stringify(launch ?? null)}.`), { code: "SANDBOX_NETWORK_OPEN" });
              }
              if (task.harnessProfile && (launch.harnessProfile !== task.harnessProfile ||
                  launch.profileImageId !== exp.piCatalog.imageId)) {
                throw Object.assign(new Error(`Refused to launch ${pairOf(task)} with a different Pi profile or image.`),
                  { code: "SANDBOX_PROFILE_UNAVAILABLE" });
              }
              if (JSON.stringify(launch.skills ?? []) !== JSON.stringify(skills.map(s => s.name))) {
                throw Object.assign(new Error(`Refused to launch ${pairOf(task)} without exactly its skills.`),
                  { code: "SANDBOX_SKILLS_UNSUPPORTED" });
              }
              return !terminal && !halted() && !blocked(task) && !budget.exhausted();
            }
          }));
        } catch (err) {
          if (err?.code === "SANDBOX_NETWORK_OPEN") {
            refused = err;
          } else if (["SANDBOX_LAUNCH_DECLINED", "SANDBOX_IMAGE_MISSING", "SANDBOX_IMAGE_PROBE_FAILED",
            "SANDBOX_PROFILE_UNAVAILABLE", "SANDBOX_SKILLS_UNSUPPORTED", "LOCAL_MODEL_UNAVAILABLE"].includes(err?.code)) {
            declined = err.code;
          } else {
            thrown = err instanceof Error ? err.message : String(err);
            logger.error(`[eval-runner] Sandbox error for ${task.strategyName}:`, thrown);
          }
        } finally {
          // Before the seat revoke, which may wait out an outage.
          endedMs = now();
          freeMemory();
          await closeSeat(seat);
        }
        if (refused) {
          // Nothing ran, and every other launch would be refused alike: fail the experiment with the reason.
          log.end(null, `${attempt} not launched: ${refused.message}`);
          settleAttempt(task, billing, null);
          unlaunch();
          delete task.retryPending;
          Object.assign(task, { status: "failed", error: refused.message, finishedAt: timestamp() });
          throw refused;
        }
        if (declined) {
          log.end(null, `${attempt} not launched: ${declined}`);
          // Nothing ran: a known $0, so a cancel here never leaves the cost unknown.
          settleAttempt(task, billing, null);
          unlaunch();
          if (terminal) return;
          if (declined === "SANDBOX_LAUNCH_DECLINED") return requeue();
          // A harness or model missing at launch is one failed probe: retry before parking the pair.
          if (declined === "SANDBOX_IMAGE_MISSING") runner.clis = runner.clis.filter(cli => cli !== task.cli);
          if (declined === "SANDBOX_SKILLS_UNSUPPORTED") runner.skillClis = runner.skillClis.filter(cli => cli !== task.cli);
          if (runner.health.miss(`launch:${pairOf(task)}`)) {
            pauseProvider(task, declined === "SANDBOX_PROFILE_UNAVAILABLE" ? "profile"
              : declined === "SANDBOX_SKILLS_UNSUPPORTED" ? "skills" : "model");
            return requeue();
          }
          task.status = "queued";
          await hold(task, `${pairOf(task)} could not launch (${declined}). Retrying before parking.`);
          await nap(PROBE_RETRY_MS);
          await runner.refreshCapabilities();
          continue;
        }
        runner.health.ok(`launch:${pairOf(task)}`);
        closeAttempt(task, record, endedMs, runResult?.exitCode ?? null, halting.aborted ? "interrupted" : attemptEnd(runResult, thrown));
        const stopped = runResult?.diskLimitExceeded?.reason;
        log.end(runResult, `${attempt} ended ${record.endedAt}: ${record.reason}, exit ${record.exitCode ?? "none"}` +
          `${thrown ? `, ${thrown}` : ""}${stopped ? `, stopped: ${stopped}` : ""}`);

        const sum = runResult ?? readBill(pendingBill.id);
        // Settle this attempt exactly once before any retry admission decision.
        const settled = settleAttempt(task, billing, sum);
        record.costUsd = settled.usd;
        if (settled.incomplete) record.costIncomplete = true;
        if (leftDraft(runResult) && !halted() && !blocked(task)) {
          task.fallbackPending = true;
        }
        last = { runResult, thrown };

        // Report metering even if the user cancelled while the sandbox was running.
        await pushState();
        if (terminal) return;
        found = await reconcile();
        if (terminal) return;
        if (!found.receipt && (halted() || blocked(task))) return requeue();
        if (found.receipt || attempt > 1 || thrown || !isTransientSandboxCrash(runResult)) break;
        logger.error(
          `[eval-runner] Transient upstream crash for ${task.strategyName} (exit=${runResult.exitCode}); retrying once in 5s preserving workspace.`
        );
        if (!budget.exhausted()) await sleep(5000);
      }

      delete task.runningSince;
      task.finishedAt = timestamp();
      const { runResult, thrown } = last;
      const stoppedFor = runResult?.diskLimitExceeded?.reason;
      let receipt = found.receipt ?? null;
      if (!receipt && thrown) {
        // Never publish a draft left behind by a failed process.
        task.error = `Sandbox error: ${thrown}`;
      } else if (!receipt && stoppedFor) {
        // Nor one left by a sandbox stopped for breaking its disk limit.
        task.error = `Sandbox stopped: ${stoppedFor}`;
      } else if (!receipt && runResult && typeof runResult.exitCode === "number" && runResult.exitCode !== 0 && !runResult.timedOut) {
        const stderrHint = (runResult.stderr || "").trim().split(/\r?\n/).filter(Boolean).slice(-1)[0] || "";
        task.error = stderrHint
          ? `Agent crashed (exit=${runResult.exitCode}): ${stderrHint.slice(0, 220)}`
          : `Agent crashed with exit code ${runResult.exitCode} without submitting a strategy.`;
      } else if (!receipt) {
        try {
          // Writes after the attempt's deadline, such as while its sandbox was stopping, never count.
          const draft = readChangedStrategy(fs, workDir, parentCode, logger,
            limitSec && task.deadlineAt ? Date.parse(task.deadlineAt) : null);
          const localCode = draft.code;
          // Rebind the attempt's seat to this claim (the draft may predate a restart) and drop its fresh key.
          const seat = localCode ? await openSeat(task.attempts ?? 1) : null;
          await closeSeat(seat);
          if (localCode && !seat) {
            if (!terminal) await requeue();
            return;
          }
          if (localCode) {
            // Registration is not keyed: after an outage, look for the create before sending it again.
            // The server stamps the seat's metadata.
            let sub;
            while (!sub) {
              try {
                sub = await apiJson(`/api/eval/runner/${exp.id}/seats/${seat.seat.id}/strategies`, {
                  method: "POST",
                  body: JSON.stringify({
                    runnerId: runner.runnerId,
                    claimGeneration: exp.claimGeneration,
                    iterationNotes: round > 1 ? `Round ${round} automated iteration` : "",
                    description: `AutoEval R${round} (${task.cli} / ${task.model})`,
                    code: localCode
                  })
                });
              } catch (err) {
                if (!(err.transient || err.cause?.transient) || !(await runner.awaitArena())) throw err;
                const again = await reconcile();
                if (again.receipt) sub = { strategy: again.receipt };
              }
            }
            const mismatch = sub.strategy ? receiptMismatch(sub.strategy, expected) : "no receipt";
            if (mismatch) task.error = `Fallback receipt ${sub.strategy?.id ?? ""} rejected: ${mismatch}.`;
            else receipt = sub.strategy;
          } else if (draft.late) {
            task.error = "./strategy.js changed after the deadline, so the Runner registered nothing.";
          } else if (parentCode) {
            task.error = runResult?.timedOut
              ? `Timed out after ${exp.timeoutSec}s without modifying strategy.js.`
              : "Agent exited without modifying parent strategy.js.";
          }
        } catch (subErr) {
          if (subErr instanceof LocalDisconnect) throw subErr;
          task.error = `Fallback submit failed: ${subErr instanceof Error ? subErr.message : String(subErr)}`;
        }
      }

      if (terminal) return;
      delete task.fallbackPending;
      if (receipt) {
        delete task.retryPending;
        task.strategyId = receipt.id;
        task.status = "submitted";
        task.error = null;
        task.summary = `Submitted ${task.strategyName} (${receipt.id})${runResult?.timedOut ? " [after timeout fallback]" : ""}` +
          `${stoppedFor ? ` [sandbox stopped: ${stoppedFor}]` : ""}`;
        // Attach telemetry to the strategy record
        await apiJson(`/api/eval/runner/strategies/${receipt.id}/telemetry`, {
          method: "POST",
          replayable: true,
          body: JSON.stringify({
            telemetry: {
              costUsd: task.costUsd,
              ...(task.costIncomplete ? { costIncomplete: true } : {}),
              ...(task.unmeteredRequests ? { unmeteredRequests: task.unmeteredRequests } : {}),
              ...(task.totalRequests ? { totalRequests: task.totalRequests } : {}),
              inputTokens: task.inputTokens,
              outputTokens: task.outputTokens,
              cacheReadTokens: task.cacheReadTokens ?? null,
              reasoningTokens: task.reasoningTokens ?? null,
              cacheHitRate: task.cacheHitRate,
              reasoningEffort: task.reasoningEffort,
              effortsObserved: task.effortsObserved,
              buildDurationSec: task.durationSec
            }
          })
        }).catch((err) => {
          if (err instanceof LocalDisconnect) {
            task.status = "coding";
            throw err;
          }
          logger.error(`[eval-runner] Telemetry failed for ${receipt.id}:`, err.message);
        });
      } else {
        task.status = "failed";
        task.error ||= found.rejected?.length
          ? `Rejected mismatched submissions: ${found.rejected.join("; ")}`
          : "Agent exited without submitting a valid strategy.";
      }

      await pushState();
    }, fail);

    await writes.catch(err => { failure ??= err; });
    if (failure && exp.status === "running") {
      if (failure instanceof LocalDisconnect) throw failure;
      roundObj.status = "failed";
      roundObj.finishedAt = timestamp();
      throw failure;
    }
    if (terminal || halted()) break;

    // Pause only after draining every started process. The checkpoint contains
    // the submitted IDs, and no other runner can claim it until the user resumes.
    if (unavailable.size || roundObj.tasks.some(task => task.status === "queued")) {
      roundObj.status = unavailable.size ? "awaiting_provider" : "awaiting_budget";
      exp.status = roundObj.status;
      await pushState();
      return;
    }

    // R2+ also seats every previous-round strategy, so each child faces its own parent; older rounds stay out.
    const submitted = (r) => r?.tasks.filter((t) => t.status === "submitted" && t.strategyId).map((t) => t.strategyId) ?? [];
    const fresh = submitted(roundObj);
    const roundStrategyIds = [...new Set([...fresh, ...submitted(exp.rounds[rIdx - 1])])];

    if (!fresh.length || roundStrategyIds.length < 2) {
      roundObj.status = "failed";
      roundObj.finishedAt = timestamp();
      exp.status = "failed";
      exp.errorMessage = fresh.length
        ? `Round ${round} produced fewer than 2 valid strategies (${roundStrategyIds.length}).`
        : `Round ${round} produced no valid strategies.`;
      await pushState();
      return;
    }

    // Feedback informs the next round's agents, so the last round has none and the final evaluation starts at once.
    if (round === exp.totalRounds) {
      roundObj.status = "completed";
      roundObj.finishedAt = timestamp();
      await pushState();
      continue;
    }

    roundObj.status = "tournament";
    roundObj.tournamentName = `${exp.name} — Round ${round}`;
    // Persist the receipt key before enqueueing, including across a lost response and restart.
    if (!roundObj.tournamentId) roundObj.tournamentKey ??= crypto.randomUUID();
    await pushState();
    if (terminal || halted()) break;

    // A resumed round waits for its existing tournament. A failed one (for example cut short by a
    // server restart) reruns once: tournaments cost CPU, not AI spend.
    let finishedTour = null;
    let experimentEnded = false;
    while (true) {
      if (!roundObj.tournamentId) {
        // The claim-scoped route admits only this experiment's submissions, so agents cannot use it.
        const tourRes = await apiJson(`/api/eval/runner/${exp.id}/tournaments`, {
          method: "POST",
          keyed: roundObj.tournamentKey,
          body: JSON.stringify({
            runnerId: runner.runnerId,
            claimGeneration: exp.claimGeneration,
            name: roundObj.tournamentName,
            strategyIds: roundStrategyIds,
            mode: "1v1",
            seedCount: exp.seedCount,
            swapSeats: exp.swapSeats
          })
        });
        if (tourRes.experiment) {
          observe(tourRes.experiment);
          break;
        }
        roundObj.tournamentId = tourRes.tournament.id;
        await pushState();
        if (terminal || halted()) break;
      }
      const waited = await waitForTournament(apiJson, sleep, exp.envId, roundObj.tournamentId, halted);
      if (!waited.tournament && !waited.experiment) break;
      if (waited.experiment) {
        observe(waited.experiment);
        experimentEnded = true;
        break;
      }
      finishedTour = waited.tournament;
      if (finishedTour.status === "completed" || roundObj.tournamentRetried) break;
      logger.error(
        `[eval-runner] Round ${round} tournament ${finishedTour.id} failed (${finishedTour.errorMessage || "unknown"}); rerunning it once.`
      );
      roundObj.tournamentId = null;
      roundObj.tournamentRetried = true;
      roundObj.tournamentKey = crypto.randomUUID();
      await pushState();
      if (terminal || halted()) break;
    }
    if (terminal || halted() || experimentEnded) break;
    if (finishedTour.status !== "completed") {
      roundObj.status = "failed";
      roundObj.finishedAt = timestamp();
      exp.status = "failed";
      exp.errorMessage = `Round ${round} tournament failed: ${finishedTour.errorMessage || "unknown"}`;
      await pushState();
      return;
    }

    prevTournament = finishedTour;
    roundObj.status = "completed";
    roundObj.finishedAt = timestamp();
    await pushState();
  }

  if (exp.status === "cancelled") {
    // Only the runner knows final metering for work already issued when the user cancelled.
    for (const round of exp.rounds) {
      if (["pending", "coding", "tournament"].includes(round.status)) {
        round.status = "cancelled";
        round.finishedAt = timestamp();
      }
      for (const task of round.tasks) {
        if (task.status === "queued" || task.status === "coding") {
          task.status = "cancelled";
          delete task.retryPending;
          if (!task.startedAt && task.costUsd == null) task.costUsd = 0;
        }
      }
    }
    await postState();
  } else if (interruptedDuringRun) {
    await postState();
  } else if (!terminal) {
    const current = exp.rounds.find(round => round.round === exp.currentRound);
    if (exp.rounds.every(round => round.status === "completed")) {
      exp.status = "completed";
      await pushState();
    } else if (shutdown.aborted) {
      // Requeues Cloud work, or parks Local work and requested pauses, without using an automatic resume.
      await release();
    } else if (pause.signal.aborted && current) {
      // Leave an accepted tournament attached. Compute may finish while the experiment is parked.
      current.status = "paused";
      exp.status = "paused";
      await pushState();
    }
  }
}

export const LOCAL_EXPERIMENT_ID = /^eval-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function validateLocalClaim(exp, id, runnerId, skillClis) {
  if (exp.id !== id || exp.targetRunnerId !== runnerId || exp.runnerId !== runnerId ||
      !LOCAL_EXPERIMENT_ID.test(id) || !/^[a-f0-9]{64}$/.test(exp.envId) || !Number.isInteger(exp.claimGeneration)) {
    throw new Error("Claim does not match this Runner or its local approval.");
  }
  // Never use unchecked queue data as bind mount paths on the workstation.
  const keys = new Set(exp.competitors.map(c => c.key));
  if (keys.size !== exp.competitors.length || [...keys].some(key =>
    typeof key !== "string" || key.length > 200 || !COMPETITOR_KEY_RE.test(key)
  )) throw new Error("Invalid Local workspace key.");
  for (const [i, round] of exp.rounds.entries()) {
    if (round.round !== i + 1 || round.tasks.length !== exp.competitors.length || round.tasks.some((task, j) => {
      const seat = exp.competitors[j];
      return task.competitorKey !== seat.key || task.round !== round.round || task.cli !== seat.cli ||
        task.model !== seat.model || task.harnessProfile !== seat.harnessProfile || /[*,]/.test(task.model) ||
        JSON.stringify(task.skills ?? []) !== JSON.stringify(seat.skills ?? []);
    })) throw new Error("Local workspace does not match the assigned competitors.");
  }
  // The server hands skill seats only to a claim that declared support for their harness.
  if (exp.competitors.some(seat => seat.skills !== undefined && (!Array.isArray(seat.skills) || !skillClis.includes(seat.cli) ||
      seat.skills.some(pin => !SKILL_ID_RE.test(pin?.id) || !/^[a-f0-9]{64}$/.test(pin?.hash))))) {
    throw new Error("Claim has skills this Runner did not offer to mount, or an invalid skill pin.");
  }
}

export class Runner {
  constructor({
    sandbox, runnerId, serverUrl, workspaceRoot, historyRoot = "", token = "", target = "cloud",
    fetch = globalThis.fetch, fs = nodeFs, sleep = delay, now = Date.now, logger = console,
    dispatchSeed = () => crypto.randomInt(1, 2 ** 31), memInfo = () => ({ totalGb: null, availableGb: null }),
    memoryReserveGb = 2, minFreeBytes = 5 * 2 ** 30, freeSpacePaths = []
  }) {
    this.sandbox = sandbox;
    this.target = target;
    if (!["local", "cloud"].includes(target)) throw new Error("Invalid Runner target.");
    if (!isArenaOrigin(serverUrl)) throw new Error("TANK_ARENA_URL must be an HTTPS origin, or HTTP on loopback.");
    if (token && token.length < 32) throw new Error("The Runner token must be at least 32 characters.");
    if (target === "local") {
      const server = new URL(serverUrl);
      if (!token || !runnerId || server.protocol !== "https:" || server.origin !== serverUrl) {
        throw new Error("A Local Runner requires an HTTPS origin, an ID and a dedicated credential.");
      }
    }
    this.runnerId = runnerId;
    this.serverUrl = serverUrl;
    this.workspaceRoot = workspaceRoot;
    if (historyRoot) {
      const rel = path.relative(workspaceRoot, historyRoot);
      if (!path.isAbsolute(historyRoot) || !(path.isAbsolute(rel) || rel === ".." || rel.startsWith(`..${path.sep}`))) {
        throw new Error("EVAL_SESSION_ROOT must be an absolute private path outside the workspace tree.");
      }
    }
    this.historyRoot = historyRoot;
    this.fs = fs;
    this.now = now;
    this.logger = logger;
    this.sleep = sleep;
    this.fetch = fetch;
    this.dispatchSeed = dispatchSeed;
    this.memInfo = memInfo;
    this.memoryReserveGb = memoryReserveGb;
    this.diskLimit = Object.freeze({ ...SANDBOX_DISK_LIMIT, minFreeBytes, freeSpacePaths: [...freeSpacePaths] });
    this.live = new Set();
    this.health = new ProbeHealth(now);
    this.apiJson = requestJson.bind(null, {
      fetch, serverUrl, token, sleep, target, claim: () => `${this.activeEvalId}:${this.claimGeneration}`,
      awaitArena: () => this.awaitArena()
    });
    this.activeEvalId = null;
    this.modelClis = {};
    this.clis = [];
    this.skillClis = [];
    this.shutdown = new AbortController();
  }

  // Returns false when already stopping, so a second signal can force an exit.
  stop() {
    if (this.shutdown.signal.aborted) return false;
    this.shutdown.abort();
    return true;
  }

  // True once an unreachable arena answers again; false if it answers now, so the failure was the request's own.
  async awaitArena() {
    for (let waited = false; ; waited = true) {
      if (!this.activeEvalId || this.shutdown.signal.aborted) return false;
      if (await this.probeArena()) return waited;
      if (!waited) this.logger.error("[eval-runner] Arena unreachable; live sandboxes keep running while the Runner waits.");
      await this.sleep(OUTAGE_PROBE_MS);
    }
  }

  // A heartbeat that never waits on a state write, which may itself be waiting for this answer.
  probeArena() {
    this.probe ??= this.postHeartbeat({ settle: false }).finally(() => { this.probe = null; });
    return this.probe;
  }

  refreshModels() {
    this.modelRefresh ??= this.loadModels().finally(() => { this.modelRefresh = null; });
    return this.modelRefresh;
  }

  async loadModels() {
    let list = null;
    try {
      list = await this.sandbox.listModels();
    } catch (err) {
      this.logger.error("[eval-runner] Model catalog probe failed:", err.message);
    }
    const fresh = Object.fromEntries((list ?? [])
      .filter((m) => m.id && Array.isArray(m.clis) && m.clis.length).map((m) => [m.id, m.clis]));
    // A model that a failed probe could not confirm stays advertised until the failure is sustained.
    const unconfirmed = Object.entries(this.modelClis)
      .filter(([id]) => !(id in fresh) && (!list || this.sandbox.probeFailed?.(id)));
    const degraded = !list || unconfirmed.length > 0;
    if (!degraded) this.health.ok("catalog");
    const sustained = degraded && this.health.miss("catalog");
    if (sustained) this.logger.error("[eval-runner] Model catalog failing for 2 min; withdrawing unconfirmed models.");
    this.modelClis = { ...fresh, ...(sustained ? {} : Object.fromEntries(unconfirmed)) };
    // Freshness tells the server that every advertised model was confirmed.
    if (list && (!unconfirmed.length || sustained)) this.catalogAt = Date.now();
    else if (sustained) this.catalogAt = undefined;
  }

  async refreshCapabilities() {
    await this.refreshModels();
    let doc = null;
    try {
      doc = await this.sandbox.runDoctor({ imagesOnly: true });
    } catch (err) {
      this.logger.error("[eval-runner] runDoctor failed:", err.message);
    }
    if (doc && doc.docker?.ok !== false) {
      this.health.ok("doctor");
      this.clis = this.sandbox.SUPPORTED_CLIS.filter((cli) => doc.images?.[cli]?.present);
      this.skillClis = this.clis.filter((cli) => doc.images[cli].skills === "v1");
      this.piCatalog = doc.images?.pi?.present ? doc.piCatalog : undefined;
      this.piCatalogAt = Date.now();
    } else if (this.health.miss("doctor")) {
      this.clis = [];
      this.skillClis = [];
      this.piCatalog = undefined;
    }
  }

  // Claims are more frequent than a full image inventory. Never claim a pinned job on cached evidence
  // after a failed lookup, even while the last successful catalog remains visible during the grace period.
  claimPiCatalog() {
    if (!this.piCatalog || !this.sandbox.inspectPiCatalog) return this.piCatalog;
    try {
      this.piCatalog = this.sandbox.inspectPiCatalog();
      this.piCatalogAt = Date.now();
      this.health.ok("pi-image");
      return this.piCatalog;
    } catch (err) {
      this.logger.error("[eval-runner] Pi claim image probe failed:", err.message);
      if (this.health.miss("pi-image")) this.piCatalog = undefined;
      return undefined;
    }
  }

  // Bills of experiments that ended while their Runner was away: only this host's journals hold them.
  async settleBills() {
    // A stopping Runner leaves them for its next start rather than outlast the stop timeout.
    if (this.activeEvalId || this.shutdown.signal.aborted || this.now() - (this.billsSweptAt ?? -Infinity) < BILL_SWEEP_MS) return;
    this.billsSweptAt = this.now();
    try {
      const { bills = [] } = await this.apiJson("/api/eval/runner/bills");
      for (const bill of bills) {
        const summary = readSettlement(this.fs, path.join(this.workspaceRoot, ".metering"), bill.id, this.logger);
        if (!summary) continue;
        const settled = createExperimentBudget({ totalCostUsd: 0, maxTotalCostUsd: Infinity })
          .startTask(bill.observedUsd).finish(summary);
        await this.apiJson(`/api/eval/runner/${bill.experimentId}/bills/${bill.id}`, {
          method: "POST",
          replayable: true,
          body: JSON.stringify({ round: bill.round, competitorKey: bill.competitorKey, ...settled })
        });
      }
    } catch (err) {
      this.logger.error("[eval-runner] Bill settlement failed:", err.message);
    }
  }

  sendHeartbeat() {
    if (this.heartbeat && this.heartbeatId === this.activeEvalId) return this.heartbeat;
    this.heartbeatId = this.activeEvalId;
    const pending = (this.heartbeat ?? Promise.resolve()).then(() => this.postHeartbeat());
    this.heartbeat = pending;
    return pending.finally(() => {
      if (this.heartbeat === pending) this.heartbeat = null;
    });
  }

  // Lets the Console warn about a memory limit this host cannot hold; absent where /proc/meminfo is missing.
  memoryReport() {
    const { totalGb, availableGb } = this.memInfo();
    return totalGb == null ? undefined : { totalGb, availableGb, reserveGb: this.memoryReserveGb };
  }

  async postHeartbeat({ settle = true } = {}) {
    try {
      const catalogAt = this.piCatalog && this.catalogAt != null ? Math.min(this.catalogAt, this.piCatalogAt) : this.catalogAt;
      const { activeExperiment } = await this.apiJson("/api/eval/runner/heartbeat", {
        method: "POST",
        body: JSON.stringify({
          runnerId: this.runnerId,
          hostname: this.target === "local" ? "Local" : os.hostname(),
          models: Object.keys(this.modelClis),
          modelClis: this.modelClis,
          piCatalog: this.piCatalog,
          catalogAt,
          catalogAgeMs: catalogAt == null ? undefined : Math.max(0, Date.now() - catalogAt),
          clis: this.clis,
          skillClis: this.skillClis,
          memory: this.memoryReport(),
          busy: Boolean(this.activeEvalId),
          activeEvalId: this.activeEvalId,
          claimGeneration: this.claimGeneration
        })
      });
      if (activeExperiment && activeExperiment.id === this.activeEvalId) {
        const observed = this.observeActive?.(activeExperiment);
        if (settle) await observed;
      }
      return true;
    } catch (err) {
      // Silence is not a lost claim: sandboxes stop only when the server says the claim moved on.
      this.logger.error("[eval-runner] heartbeat error:", err.message);
      return false;
    }
  }

  async start() {
    await this.refreshCapabilities();
    this.logger.log(
      `[eval-runner:${this.runnerId}] Online -> ${this.serverUrl} (${Object.keys(this.modelClis).length} coding models, clis=[${this.clis.join(",")}], workspace=${this.workspaceRoot})`
    );
    await this.sendHeartbeat();
    if (this.target === "local") return;
    try {
      const { recovered } = await this.apiJson("/api/eval/runner/recover", {
        method: "POST",
        body: JSON.stringify({ runnerId: this.runnerId })
      });
      if (recovered > 0) this.logger.log(`[eval-runner:${this.runnerId}] Recovered ${recovered} interrupted experiment(s).`);
    } catch (err) {
      this.logger.error("[eval-runner] recovery failed:", err.message);
    }
  }

  async pollOnce(experimentId, onClaim) {
    if (this.shutdown.signal.aborted || (this.target === "local" && !experimentId)) return null;
    if (this.activeEvalId) throw new Error("Runner is already executing an experiment.");
    const offered = this.claimPiCatalog();
    const skillClis = [...this.skillClis];
    const { experiment: exp } = await this.apiJson("/api/eval/runner/claim", {
      method: "POST",
      keyed: true,
      body: JSON.stringify({ runnerId: this.runnerId, experimentId, piCatalog: offered, skillClis })
    });
    if (!exp || exp.status !== "running") return exp ?? null;
    if ((exp.executionTarget ?? "cloud") !== this.target) {
      throw new Error("Claim does not match this Runner or its local approval.");
    }
    if (this.target === "local") validateLocalClaim(exp, experimentId, this.runnerId, skillClis);
    if ((exp.piCatalog && exp.piCatalog.imageId !== offered?.imageId) ||
        exp.rounds.some(round => round.tasks.some(t => t.harnessProfile !== undefined &&
          (t.cli !== "pi" || !exp.piCatalog?.profiles.includes(t.harnessProfile))))) {
      throw new Error("Claim requires a different Pi profile or image.");
    }

    this.activeEvalId = exp.id;
    this.claimGeneration = exp.claimGeneration;
    await this.sendHeartbeat();
    this.logger.log(`[eval-runner:${this.runnerId}] Claimed experiment ${exp.id} (${exp.name})`);
    try {
      onClaim?.(exp.id);
      // A refresh while the claim was in flight cannot invalidate the accepted lease. Return it
      // without starting any of its seats if the image has been replaced in the meantime.
      if (exp.piCatalog && this.piCatalog && exp.piCatalog.imageId !== this.piCatalog.imageId) {
        exp.unavailableProfiles = [...new Set(exp.rounds.flatMap(r => r.tasks.map(t => t.harnessProfile).filter(Boolean)))];
        const released = await this.apiJson(`/api/eval/runner/${exp.id}/release`, {
          method: "POST", replayable: true, body: JSON.stringify({ experiment: exp })
        });
        return released.experiment;
      }
      await executeExperiment(exp, this);
      const outcome = this.shutdown.signal.aborted && exp.status !== "completed" ? "Released" : "Finished";
      const cost = exp.costIncomplete ? `unknown (known subtotal $${exp.totalCostUsd})` : `$${exp.totalCostUsd}`;
      this.logger.log(`[eval-runner:${this.runnerId}] ${outcome} experiment ${exp.id} status=${exp.status} cost=${cost}`);
    } catch (err) {
      if (exp.status !== "running" || err instanceof StateWriteError || err.transient) throw err;
      if (err instanceof LocalDisconnect) {
        // A lost POST response is ambiguous. Reconcile durable receipts before spending again.
        this.logger.error(`[eval-runner:${this.runnerId}] Connection lost; parking ${exp.id}.`);
        for (const round of exp.rounds) {
          if (round.status === "coding" || round.status === "tournament") round.status = "paused";
          for (const task of round.tasks) {
            if (task.status !== "coding") continue;
            task.status = "queued";
            delete task.runningSince;
            task.retryPending = true;
          }
        }
        exp.status = "paused";
      } else {
        this.logger.error(`[eval-runner:${this.runnerId}] Experiment ${exp.id} crashed:`, err);
        exp.status = "failed";
        exp.errorMessage = err instanceof Error ? err.message : String(err);
      }
      // If the host is still unreachable, its lease expires and the server parks the last checkpoint.
      const { experiment } = await this.apiJson(`/api/eval/runner/${exp.id}/state`, {
        method: "POST",
        replayable: true,
        body: JSON.stringify({ experiment: exp })
      });
      if (isTerminal(experiment?.status) || experiment?.status === "paused") return experiment;
    } finally {
      this.observeActive = null;
      this.activeEvalId = null;
      this.claimGeneration = undefined;
      await this.sendHeartbeat();
    }
    return exp;
  }
}

async function main() {
  if ((process.env.COMPUTE_WORKER_TOKEN || "").trim().length < 32) {
    throw new Error("Set COMPUTE_WORKER_TOKEN (at least 32 characters) to the server's value.");
  }
  const workspaceRoot = process.env.EVAL_WORKSPACE_ROOT || path.join(os.homedir(), ".cache", "tank-arena-eval");
  process.on("exit", lockWorkspace(nodeFs, workspaceRoot));
  const runner = new Runner({
    sandbox: await loadSandboxModule(),
    serverUrl: (process.env.TANK_ARENA_URL || "https://tank.ai.jingtao.fun").replace(/\/+$/, ""),
    token: (process.env.COMPUTE_WORKER_TOKEN || "").trim(),
    runnerId: (process.env.EVAL_RUNNER_ID || `eval-${os.hostname()}`).trim(),
    historyRoot: process.env.EVAL_SESSION_ROOT?.trim(),
    workspaceRoot,
    memInfo: readMemInfo,
    memoryReserveGb: memoryReserveGb(process.env.EVAL_MEMORY_RESERVE_GB),
    ...diskFloor(process.env.EVAL_MIN_FREE_GB, process.env.EVAL_FREE_SPACE_PATHS)
  });
  const pollMs = Math.max(2000, Number(process.env.EVAL_POLL_MS || 4000));
  const heartbeatMs = Math.max(5000, Number(process.env.EVAL_HEARTBEAT_MS || 10000));
  // Each live sandbox also stops its container on these signals; the runner then requeues it and releases the claim.
  for (const sig of ["SIGTERM", "SIGINT"]) {
    process.on(sig, () => {
      if (runner.stop()) console.log(`[eval-runner] ${sig}: interrupting live sandboxes, then exiting. Repeat to force.`);
      else process.exit(128 + os.constants.signals[sig]);
    });
  }
  await runner.start();
  setInterval(() => runner.sendHeartbeat(), heartbeatMs);
  setInterval(() => runner.refreshModels(), 10_000);
  setInterval(() => runner.refreshCapabilities(), 300_000);

  const stopping = runner.shutdown.signal;
  while (!stopping.aborted) {
    try {
      if (await runner.pollOnce()) continue;
    } catch (err) {
      console.error("[eval-runner] poll error:", err.message);
    }
    await runner.settleBills();
    await wait(pollMs, undefined, { signal: stopping }).catch(() => {});
  }
  process.exit(0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error("[eval-runner] fatal:", err);
    process.exit(1);
  });
}
