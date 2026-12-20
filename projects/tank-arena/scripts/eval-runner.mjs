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
  if (!runResult || typeof runResult.exitCode !== "number" || runResult.exitCode === 0 || runResult.timedOut) {
    return false;
  }
  if (TRANSIENT_UPSTREAM_STATUS.has(runResult.proxy?.lastStatus)) return true;
  const stderr = runResult.stderr || "";
  return TRANSIENT_TRANSPORT_ERROR_RE.test(`${stderr}\n${runResult.stdout || ""}`) || TRANSIENT_STATUS_RE.test(stderr);
}

const USAGE_FIELDS = ["inputTokens", "outputTokens", "cacheReadTokens", "reasoningTokens"];

// Cost is settled per attempt by the budget; only usage is summed here.
function mergeUsage(first, second) {
  if (!first) return second;
  if (!second) return first;
  const usage = Object.fromEntries(
    USAGE_FIELDS.map((k) => [k, (first.usage?.[k] || 0) + (second.usage?.[k] || 0)])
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
  delete task.pendingBill;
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

function readChangedStrategy(fs, workDir, parentCode, logger) {
  const root = fs.realpathSync(workDir);
  const candidates = [];
  const walk = (dir, depth) => {
    if (depth > 3) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      logger.error(`[eval-runner] Cannot list ${dir}:`, err.message);
      return;
    }
    for (const ent of entries) {
      if (ent.name === "node_modules" || ent.name.startsWith(".")) continue;
      const full = path.join(dir, ent.name);
      if (!ent.isDirectory() && ent.name !== "strategy.js") continue;
      try {
        const stat = fs.lstatSync(full);
        if (stat.isSymbolicLink()) continue;
        const real = fs.realpathSync(full);
        const rel = path.relative(root, real);
        if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) continue;
        if (stat.isDirectory()) walk(full, depth + 1);
        else if (stat.isFile()) candidates.push({ real, atRoot: depth === 0, mtimeMs: stat.mtimeMs });
      } catch (err) {
        logger.error(`[eval-runner] Cannot inspect ${full}:`, err.message);
      }
    }
  };
  walk(workDir, 0);
  candidates.sort((a, b) => Number(b.atRoot) - Number(a.atRoot) || b.mtimeMs - a.mtimeMs);
  for (const { real } of candidates) {
    try {
      const code = fs.readFileSync(real, "utf8");
      if (code.trim() && code !== parentCode) return code;
    } catch (err) {
      logger.error(`[eval-runner] Cannot read ${real}:`, err.message);
    }
  }
  return null;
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

// The official engine, match driver and scoring code with a local match runner, as ./reference/.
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

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

const TRANSIENT_HTTP = new Set([429, 500, 502, 503, 504]);
// About a minute of backoff, well inside the server's 90 s lease, so a server restart is not an experiment failure.
const RETRY_WAITS_MS = [600, 1200, 2400, 4800, 9600, 15_000, 15_000, 15_000];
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

async function requestJson({ fetch, serverUrl, token, sleep, claim, target }, urlPath, { method = "GET", body, keyed, replayable } = {}) {
  const headers = {};
  if (token && urlPath.startsWith("/api/eval/runner/")) {
    headers.Authorization = `Bearer ${token}`;
    if (urlPath.startsWith("/api/eval/runner/strategies/")) headers["X-Eval-Claim"] = claim();
  }
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (keyed) headers["Idempotency-Key"] = typeof keyed === "string" ? keyed : crypto.randomUUID();

  const maxAttempts = method === "GET" || keyed || replayable ? RETRY_WAITS_MS.length + 1 : 1;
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

// The Runner registers ./strategy.js itself when an agent stops without a verified submission.
function runConditions(timeoutSec, reference) {
  return [
    timeoutSec > 0
      ? `Time budget: ${Math.round(timeoutSec / 60)} minutes of wall-clock time for this run; the process is stopped at the limit.`
      : `Time budget: none set. Stop once further changes no longer improve your results.`,
    `If you stop without a verified submission, including at the time limit, the Runner registers the current ./strategy.js with your assigned metadata, provided it passes validation and differs from the parent. Keep it valid at every step.`,
    `Use only this environment's API: never fetch strategies from another environment (including public) or from source repositories.`,
    ...(reference
      ? [`./reference/ (read-only) holds the official engine, match driver and scoring code with a local match runner for unlimited local games; start with ./reference/README.md.`]
      : [])
  ];
}

function buildHeadlessPrompt({
  serverUrl,
  envId,
  variant,
  round,
  task,
  promptVersion,
  parentStrategyId,
  prevTournamentId,
  prevTournamentName,
  rivals,
  timeoutSec = 0,
  parentBytes = null,
  reference = false
}) {
  const envApi = `${serverUrl}/api/env/${envId}`;
  const isTactical = variant === "tactical-fog";
  // An operator may switch the active guide after the Runner assigns promptVersion.
  const guideUrl = `${envApi}/prompts/${encodeURIComponent(promptVersion)}?format=text`;

  if (round === 1) {
    return [
      `NON-INTERACTIVE HEADLESS BENCHMARK RUN (Round 1 Cold-Start).`,
      `Do NOT ask the user questions or wait for confirmation — complete development, validation, sparring, and final HTTP submission autonomously.`,
      ...runConditions(timeoutSec, reference),
      ``,
      `1. Read the assigned rules and contract first: curl -fsS '${guideUrl}'`,
      `2. Write your ${isTactical ? "decideSquad" : "decide"} strategy into ./strategy.js inside your current workspace.`,
      `3. Validate via POST ${envApi}/strategies/validate (gameVariant="${variant}") until report.valid === true.`,
      `4. Spar via POST ${envApi}/strategies/sparring (gameVariant="${variant}") against the built-ins and against differently styled rivals you write yourself, passed as baselineCode (never rival strategy IDs). The built-ins are only a floor: you are ranked against the other agents' strategies. Send one sparring request at a time and compare both seats.`,
      `5. Submit directly to POST ${envApi}/strategies with EXACT metadata:`,
      `   - gameVariant: "${variant}"`,
      `   - name: "${task.strategyName}"`,
      `   - model: "${task.model}"`,
      `   - author: "AutoEval"`,
      `   - agentHarness: "${task.cli}"`,
      `   - promptVersion: "${promptVersion}"`,
      `   - description: concise summary of your algorithm`,
      `   - code: full contents of ./strategy.js`,
      `6. Print receipt.id and the final sparring result. If you fix and resubmit, only your latest submission with this exact metadata counts.`
    ].join("\n");
  }

  const replayFields = isTactical
    ? "replay.tacticalFrames, replay.tacticalArena and replay.tacticalRules (offline only; live observations are fog-limited)"
    : "replay.frames, replay.arena and replay.rules";
  return [
    `NON-INTERACTIVE HEADLESS BENCHMARK RUN (Round ${round} Black-Box Iteration).`,
    `Do NOT ask the user questions or wait for confirmation — diagnose, improve, validate, spar, and submit autonomously.`,
    ...runConditions(timeoutSec, reference),
    ``,
    `[Iteration Context]`,
    `- Environment: ${envId} (blindMode: competitor source code is hidden and sparring against rivals is disabled by the server; your registered parent strategy is placed at ./strategy.js and a read-only copy at ./prev-strategy.js)`,
    `- Game Variant: ${variant}`,
    `- Parent Strategy ID: ${parentStrategyId}${parentBytes == null ? "" : ` (${parentBytes} bytes; the guide states the size limit)`}`,
    `- Previous Tournament: "${prevTournamentName}" (${prevTournamentId})`,
    `- Tournament Standings & Match List: GET ${envApi}/tournaments/${prevTournamentId}`,
    `- Post-Mortem Analysis: GET ${envApi}/strategies/${parentStrategyId}/analysis?tournamentId=${prevTournamentId}`,
    `- Match Replays: GET ${envApi}/matches/<MATCH_ID>. Inspect ${replayFields} and replay.actionTape when available.`,
    ``,
    `[Required Steps]`,
    `1. Use this assigned guide and promptVersion even if analysis links to a newer version: curl -fsS '${guideUrl}'`,
    `2. Fetch the tournament standings and your analysis. Inspect relevant loss/draw replays from the official tournament to diagnose rival tactics and your own weaknesses (tip: summarize the large tournament and replay JSONs with a quick node script instead of printing raw JSON to stdout).`,
    `3. Improve ./strategy.js to fix the diagnosed weaknesses.`,
    `4. Validate via POST ${envApi}/strategies/validate (gameVariant="${variant}") until report.valid === true.`,
    `5. Spar via POST ${envApi}/strategies/sparring (gameVariant="${variant}") in SEPARATE runs with identical seeds, swapSeats and maxTicks, one request at a time: (a) the built-in benchmark run (omit opponentIds, baselineCode and selfPlay — built-ins are only a floor); (b) the parent comparison run with only baselineCode: fs.readFileSync("prev-strategy.js","utf8"); (c) a rival-model run: write a sparring partner that copies the strongest rival's habits you saw in the tournament replays (movement, armor facing, shot choice) and pass it as baselineCode, because your parent is only one entry in the next tournament: it also seats every other previous-round strategy and the other agents' new ones. Check report.byOpponent in each run before claiming an improvement, and verify on fresh seeds you did not tune on. selfPlay: true (a mirror match) is only a symmetry check, never a comparison with your parent. Do NOT pass rival strategy IDs in opponentIds (HTTP 403 in blindMode).`,
    `6. Submit directly to POST ${envApi}/strategies with EXACT metadata:`,
    `   - gameVariant: "${variant}"`,
    `   - name: "${task.strategyName}"`,
    `   - model: "${task.model}"`,
    `   - author: "AutoEval"`,
    `   - agentHarness: "${task.cli}"`,
    `   - promptVersion: "${promptVersion}"`,
    `   - parentStrategyId: "${parentStrategyId}"`,
    `   - basedOnTournamentId: "${prevTournamentId}"`,
    `   - iterationNotes: concise summary of diagnosed weaknesses & fixes`,
    `   - description: concise summary of updated ${isTactical ? "2v2 squad" : "ricochet"} algorithm`,
    `   - code: full contents of ./strategy.js`,
    `7. Print receipt.id and the final sparring result. If you fix and resubmit, only your latest submission with this exact metadata counts.`
  ].join("\n");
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

async function executeExperiment(exp, runner) {
  const { sandbox: sandboxMod, apiJson, serverUrl, workspaceRoot, fs, sleep, now, logger } = runner;
  const timestamp = (ms = now()) => new Date(ms).toISOString();
  let terminal = false;
  const pause = new AbortController();
  const shutdown = runner.shutdown.signal;
  // Cloud leaves a stopped lease to expire. Local must checkpoint a pause before exiting.
  const halted = () => pause.signal.aborted || shutdown.aborted;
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
    if (experiment?.claimLost) {
      terminal = true;
      exp.status = "failed";
      exp.errorMessage = experiment.errorMessage;
      pause.abort();
      return;
    }
    if (experiment?.status === "pausing" || experiment?.status === "paused") pause.abort();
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
  if ((runner.target === "local" && shutdown.aborted) || runner.disconnected) pause.abort();

  const postState = async () => {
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
    writes = writes.then(() => terminal ? undefined : postState());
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
    let summary = readBill(bill.id);
    const journal = `${receiptPath(bill.id)}.charges`;
    if (!summary && /^[0-9a-f-]{36}$/.test(bill.id) && fs.existsSync(journal)) {
      // Discard a partial final line after a crash. The subtotal may already include a peer snapshot.
      const charges = fs.readFileSync(journal, "utf8").split("\n").slice(0, -1).map(Number);
      const known = charges.filter(n => Number.isFinite(n) && n >= 0);
      summary = { cost: { source: "unavailable", totalUsd: sumKnown(known), totalRequests: known.length } };
    }
    if ((summary?.exitCode === 0 || summary?.timedOut) && !exp.unavailableModels?.includes(task.model)) task.fallbackPending = true;
    task.attempts = bill.attempt;
    task.costIncomplete = bill.priorIncomplete || !summary;
    settleAttempt(task, budget.startTask(bill.observedUsd), summary);
    if (summary) delete task.costPending;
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
    await pushState();
    if (terminal) break;

    const rivalsFromPrev = prevTournament
      ? prevTournament.standings.map((s) => s.strategyId)
      : [];

    // Execute all competitor sandboxes in this round with configured concurrency
    let failure;
    const queued = roundObj.tasks.filter(task => task.status === "queued");
    const unavailable = new Set();
    const signals = new Map();
    const pauseProvider = (model, interrupt = true) => {
      if (terminal || unavailable.has(model)) return;
      unavailable.add(model);
      exp.unavailableModels = [...unavailable];
      delete runner.modelClis[model];
      if (interrupt) signals.get(model)?.abort();
      // Record the pause even if the runner restarts while other processes are draining.
      void pushState().catch(err => { failure ??= err; terminal = true; });
    };
    runner.observeModels = (models) => {
      for (const task of queued) {
        if ((task.status === "queued" || task.status === "coding") && !models[task.model]?.includes?.(task.cli) &&
            !sandboxMod.probeFailed?.(task.model)) {
          pauseProvider(task.model);
        }
      }
    };
    runner.observeImages = clis => {
      for (const task of queued) {
        if ((task.status === "queued" || task.status === "coding") && !clis.includes(task.cli)) pauseProvider(task.model);
      }
    };
    if (queued.length && !halted()) {
      await runner.refreshCapabilities();
      for (const task of queued) {
        if (!runner.catalogAt || !runner.clis.includes(task.cli) || !runner.modelClis[task.model]?.includes(task.cli)) {
          pauseProvider(task.model);
        }
      }
    }
    await runPool(queued, exp.concurrency, async (task) => {
      if (terminal || halted() || unavailable.size) return;
      if (!runner.catalogAt) {
        await runner.refreshModels();
        if (!runner.catalogAt) return pauseProvider(task.model);
        if (terminal || halted() || unavailable.size) return;
      }
      if (sandboxMod.probeFailed?.(task.model)) return pauseProvider(task.model, false);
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
      const logOutPath = path.join(workspaceRoot, ".agent-logs", exp.id, `round-${round}`, `${task.competitorKey}.log`);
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
        const verified = own.filter((s) => !receiptMismatch(s, expected));
        if (verified.length) return { receipt: verified[0] };
        const rejected = own.map((s) => `${s.id} (${receiptMismatch(s, expected)})`);
        if (rejected.length) logger.error(`[eval-runner] Ignoring mismatched submissions: ${rejected.join("; ")}`);
        return { rejected };
      };
      const openSeat = async (attempt) => {
        const res = await apiJson(`/api/eval/runner/${exp.id}/seats`, {
          method: "POST",
          replayable: true,
          body: JSON.stringify({
            runnerId: runner.runnerId, claimGeneration: exp.claimGeneration, round,
            competitorKey: task.competitorKey, attempt, promptVersion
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
      let found = retrying ? await reconcile() : {};
      if (terminal || (!found.receipt && (halted() || unavailable.size ||
          (!task.fallbackPending && budget.exhausted())))) return;

      const promptText = buildHeadlessPrompt({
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
        reference: Boolean(task.referenceHash)
      });
      const retryPrompt = `Your previous attempt was interrupted before a verified submission was recorded. Inspect any existing ./strategy.js in this workspace, finish validation and sparring, and submit.\n\n${promptText}`;

      task.status = "coding";
      delete task.runningSince;
      const priorSec = retrying ? task.durationSec ?? 0 : 0;
      let t0 = null;
      let last = { runResult: null, thrown: null };
      const requeue = async () => {
        delete task.pendingBill;
        delete task.runningSince;
        task.status = "queued";
        if (task.attempts) {
          task.retryPending = true;
          task.summary = pause.signal.aborted
            ? "Paused by operator. Workspace kept for resume."
            : shutdown.aborted
              ? "Interrupted by a runner shutdown. Workspace kept for resume."
              : unavailable.size
              ? "Provider unavailable. Workspace kept for manual resume."
              : `Retry pending after transient failure on attempt ${task.attempts}; resumes after a budget top-up.`;
        }
        await pushState();
        if (terminal && !task.startedAt && task.costUsd == null) task.costUsd = 0;
      };
      while (!found.receipt && !task.fallbackPending) {
        if (terminal) {
          if (!task.startedAt && task.costUsd == null) task.costUsd = 0;
          return;
        }
        // Recheck at the launch boundary: a peer may have settled a bill during setup or backoff.
        if (halted() || unavailable.size || budget.exhausted()) return requeue();
        const attempt = (task.attempts ?? 0) + 1;
        const pendingBill = task.pendingBill = {
          id: crypto.randomUUID(), attempt, observedUsd: 0, priorIncomplete: Boolean(task.costIncomplete)
        };
        t0 ??= now();
        // Lets the UI tick a live duration; earlier attempts count, as in durationSec.
        task.runningSince = timestamp(t0 - priorSec * 1000);
        // Checkpointed with the launch, so a restart still recognizes this attempt's submissions.
        const seat = await openSeat(attempt);
        await pushState();
        if (terminal) {
          task.costUsd ??= 0;
          return;
        }
        if (!seat || halted() || unavailable.size || budget.exhausted()) {
          await closeSeat(seat);
          return requeue();
        }
        task.attempts = attempt;
        if (task.retryPending) task.summary = "";
        delete task.retryPending;
        task.startedAt ??= timestamp();
        const billing = budget.startTask();
        const summaryOut = receiptPath(pendingBill.id);
        let runResult = null;
        let thrown = null;
        try {
          if (!signals.has(task.model)) signals.set(task.model, new AbortController());
          const cpus = exp.sandboxCpus ?? 2;
          // No network: the model is reached through the proxy socket and the arena through the seat's socket.
          const arena = { origin: serverUrl, envId: exp.envId, key: seat.key, fetch: runner.fetch };
          runResult = await withSeatApi(arena, api => sandboxMod.runSandbox({
            cpus,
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
            signal: AbortSignal.any([pause.signal, shutdown, signals.get(task.model).signal]),
            cli: task.cli,
            model: task.model,
            allowedModels: [task.model],
            reasoningEffort: task.reasoningEffort,
            allowAll: true,
            network: "llm-only",
            seatSocketPath: api.socketPath,
            workspace: workDir,
            historyDir,
            resumeHistory: Boolean(historyDir && (retrying || attempt > 1)),
            tags: ["tank-arena", `eval:${exp.id}`, `round:${round}`],
            summaryOut,
            timeoutSec: exp.timeoutSec,
            captureOutput: true,
            quiet: true,
            prompt: api.localize(attempt === 1 ? promptText : retryPrompt),
            // Final gate after async proxy setup, immediately before the container starts.
            shouldLaunch: () => !terminal && !halted() && !unavailable.size && !budget.exhausted()
          }));
        } catch (err) {
          if (err?.code === "SANDBOX_IMAGE_MISSING" || err?.code === "LOCAL_MODEL_UNAVAILABLE") {
            if (err.code === "SANDBOX_IMAGE_MISSING") runner.clis = runner.clis.filter(cli => cli !== task.cli);
            pauseProvider(task.model);
          }
          if (err?.code === "SANDBOX_LAUNCH_DECLINED") {
            // Nothing ran: a known $0, so a cancel here never leaves the cost unknown.
            settleAttempt(task, billing, null);
            if (attempt === 1) delete task.startedAt;
            if (attempt > 1) task.attempts = attempt - 1;
            else delete task.attempts;
            if (terminal) return;
            return requeue();
          }
          thrown = err instanceof Error ? err.message : String(err);
          logger.error(`[eval-runner] Sandbox error for ${task.strategyName}:`, thrown);
        } finally {
          await closeSeat(seat);
        }
        if (runResult && (runResult.stdout || runResult.stderr)) {
          const entry = `=== attempt=${attempt} exitCode=${runResult.exitCode} timedOut=${Boolean(runResult.timedOut)} ===\n--- STDOUT ---\n${runResult.stdout || ""}\n--- STDERR ---\n${runResult.stderr || ""}\n`;
          fs.mkdirSync(path.dirname(logOutPath), { recursive: true, mode: 0o700 });
          if (attempt === 1) fs.writeFileSync(logOutPath, entry, "utf8");
          else fs.appendFileSync(logOutPath, `\n${entry}`, "utf8");
        }

        const sum = runResult ?? readBill(pendingBill.id);
        // Settle this attempt exactly once before any retry admission decision.
        settleAttempt(task, billing, sum);
        if ((runResult?.exitCode === 0 || runResult?.timedOut) && !halted() && !unavailable.has(task.model)) {
          task.fallbackPending = true;
        }
        task.durationSec = priorSec + Math.round((now() - t0) / 1000);
        last = { runResult, thrown };

        // Report metering even if the user cancelled while the sandbox was running.
        await pushState();
        if (terminal) return;
        found = await reconcile();
        if (terminal) return;
        if (!found.receipt && (halted() || unavailable.has(task.model))) return requeue();
        if (found.receipt || attempt > 1 || thrown || !isTransientSandboxCrash(runResult)) break;
        logger.error(
          `[eval-runner] Transient upstream crash for ${task.strategyName} (exit=${runResult.exitCode}); retrying once in 5s preserving workspace.`
        );
        if (!budget.exhausted()) await sleep(5000);
      }

      delete task.runningSince;
      task.finishedAt = timestamp();
      const { runResult, thrown } = last;
      let receipt = found.receipt ?? null;
      if (!receipt && thrown) {
        // Never publish a draft left behind by a failed process.
        task.error = `Sandbox error: ${thrown}`;
      } else if (!receipt && runResult && typeof runResult.exitCode === "number" && runResult.exitCode !== 0 && !runResult.timedOut) {
        const stderrHint = (runResult.stderr || "").trim().split(/\r?\n/).filter(Boolean).slice(-1)[0] || "";
        task.error = stderrHint
          ? `Agent crashed (exit=${runResult.exitCode}): ${stderrHint.slice(0, 220)}`
          : `Agent crashed with exit code ${runResult.exitCode} without submitting a strategy.`;
      } else if (!receipt) {
        try {
          const localCode = readChangedStrategy(fs, workDir, parentCode, logger);
          // Rebind the attempt's seat to this claim (the draft may predate a restart) and drop its fresh key.
          const seat = localCode ? await openSeat(task.attempts ?? 1) : null;
          await closeSeat(seat);
          if (localCode && !seat) {
            if (!terminal) await requeue();
            return;
          }
          if (localCode) {
            // Registration is not keyed. Never retry an ambiguous create. The server stamps the seat's metadata.
            const sub = await apiJson(`/api/eval/runner/${exp.id}/seats/${seat.seat.id}/strategies`, {
              method: "POST",
              body: JSON.stringify({
                runnerId: runner.runnerId,
                claimGeneration: exp.claimGeneration,
                iterationNotes: round > 1 ? `Round ${round} automated iteration` : "",
                description: `AutoEval R${round} (${task.cli} / ${task.model})`,
                code: localCode
              })
            });
            const mismatch = sub.strategy ? receiptMismatch(sub.strategy, expected) : "no receipt";
            if (mismatch) task.error = `Fallback receipt ${sub.strategy?.id ?? ""} rejected: ${mismatch}.`;
            else receipt = sub.strategy;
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
        task.summary = `Submitted ${task.strategyName} (${receipt.id})${runResult?.timedOut ? " [after timeout fallback]" : ""}`;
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
    }, (err) => {
      if (terminal) logger.error(`[eval-runner] Error while stopping ${exp.id}:`, err);
      else failure = err;
      terminal = true;
      if (err instanceof LocalDisconnect) pause.abort();
    });

    runner.observeModels = null;
    runner.observeImages = null;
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
    if (pause.signal.aborted && current && current.status !== "completed") {
      // Leave an accepted tournament attached. Compute may finish while the experiment is parked.
      current.status = "paused";
      exp.status = "paused";
    } else if (!shutdown.aborted) {
      exp.status = "completed";
    }
    await pushState();
  }
}

export const LOCAL_EXPERIMENT_ID = /^eval-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function validateLocalClaim(exp, id, runnerId) {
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
        task.model !== seat.model || /[*,]/.test(task.model);
    })) throw new Error("Local workspace does not match the assigned competitors.");
  }
}

export class Runner {
  constructor({
    sandbox, runnerId, serverUrl, workspaceRoot, historyRoot = "", token = "", target = "cloud",
    fetch = globalThis.fetch, fs = nodeFs, sleep = delay, now = Date.now, logger = console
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
    this.apiJson = requestJson.bind(null, {
      fetch, serverUrl, token, sleep, target, claim: () => `${this.activeEvalId}:${this.claimGeneration}`
    });
    this.activeEvalId = null;
    this.modelClis = {};
    this.clis = [];
    this.shutdown = new AbortController();
  }

  // Returns false when already stopping, so a second signal can force an exit.
  stop() {
    if (this.shutdown.signal.aborted) return false;
    this.shutdown.abort();
    if (this.target === "local") this.observeActive?.({ status: "pausing" });
    return true;
  }

  refreshModels() {
    this.modelRefresh ??= this.loadModels().finally(() => { this.modelRefresh = null; });
    return this.modelRefresh;
  }

  async loadModels() {
    const catalogAt = Date.now();
    try {
      const list = await this.sandbox.listModels();
      this.modelClis = Object.fromEntries(
        list.filter((m) => m.id && Array.isArray(m.clis) && m.clis.length).map((m) => [m.id, m.clis])
      );
      this.catalogAt = catalogAt;
    } catch {
      this.catalogAt = undefined;
      this.modelClis = {};
      this.logger.error("[eval-runner] Model catalog unavailable; clearing advertised models.");
      // An inconclusive probe is not evidence that a healthy in-flight inference was revoked.
      return;
    }
    this.observeModels?.(this.modelClis);
  }

  async refreshCapabilities() {
    await this.refreshModels();
    try {
      const doc = await this.sandbox.runDoctor({ imagesOnly: true });
      this.clis = this.sandbox.SUPPORTED_CLIS.filter((cli) => doc.images?.[cli]?.present);
      if (doc.docker?.ok !== false) this.observeImages?.(this.clis);
    } catch (err) {
      this.clis = [];
      this.logger.error("[eval-runner] runDoctor failed:", err.message);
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

  async postHeartbeat() {
    try {
      const { activeExperiment } = await this.apiJson("/api/eval/runner/heartbeat", {
        method: "POST",
        body: JSON.stringify({
          runnerId: this.runnerId,
          hostname: this.target === "local" ? "Local" : os.hostname(),
          models: Object.keys(this.modelClis),
          modelClis: this.modelClis,
          catalogAt: this.catalogAt,
          catalogAgeMs: this.catalogAt == null ? undefined : Math.max(0, Date.now() - this.catalogAt),
          clis: this.clis,
          busy: Boolean(this.activeEvalId),
          activeEvalId: this.activeEvalId,
          claimGeneration: this.claimGeneration
        })
      });
      if (activeExperiment && activeExperiment.id === this.activeEvalId) {
        await this.observeActive?.(activeExperiment);
      }
    } catch (err) {
      this.logger.error("[eval-runner] heartbeat error:", err.message);
      if (this.target === "local" && this.activeEvalId) {
        this.disconnected = true;
        this.observeActive?.({ status: "pausing" });
      }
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
    const { experiment: exp } = await this.apiJson("/api/eval/runner/claim", {
      method: "POST",
      keyed: true,
      body: JSON.stringify({ runnerId: this.runnerId, experimentId })
    });
    if (!exp || exp.status !== "running") return exp ?? null;
    if ((exp.executionTarget ?? "cloud") !== this.target) {
      throw new Error("Claim does not match this Runner or its local approval.");
    }
    if (this.target === "local") validateLocalClaim(exp, experimentId, this.runnerId);

    this.activeEvalId = exp.id;
    this.claimGeneration = exp.claimGeneration;
    this.disconnected = false;
    await this.sendHeartbeat();
    this.logger.log(`[eval-runner:${this.runnerId}] Claimed experiment ${exp.id} (${exp.name})`);
    try {
      onClaim?.(exp.id);
      await executeExperiment(exp, this);
      const outcome = this.shutdown.signal.aborted && exp.status === "running" ? "Interrupted" : "Finished";
      const cost = exp.costIncomplete ? `unknown (known subtotal $${exp.totalCostUsd})` : `$${exp.totalCostUsd}`;
      this.logger.log(`[eval-runner:${this.runnerId}] ${outcome} experiment ${exp.id} status=${exp.status} cost=${cost}`);
    } catch (err) {
      if (exp.status !== "running" || err instanceof StateWriteError || err.transient) throw err;
      if (err instanceof LocalDisconnect || this.disconnected) {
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
      this.observeModels = null;
      this.observeImages = null;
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
  const runner = new Runner({
    sandbox: await loadSandboxModule(),
    serverUrl: (process.env.TANK_ARENA_URL || "https://tank.ai.jingtao.fun").replace(/\/+$/, ""),
    token: (process.env.COMPUTE_WORKER_TOKEN || "").trim(),
    runnerId: (process.env.EVAL_RUNNER_ID || `eval-${os.hostname()}`).trim(),
    historyRoot: process.env.EVAL_SESSION_ROOT?.trim(),
    workspaceRoot: process.env.EVAL_WORKSPACE_ROOT || path.join(os.homedir(), ".cache", "tank-arena-eval")
  });
  const pollMs = Math.max(2000, Number(process.env.EVAL_POLL_MS || 4000));
  const heartbeatMs = Math.max(5000, Number(process.env.EVAL_HEARTBEAT_MS || 10000));
  // Each live sandbox also stops its container on these signals; the runner then requeues it as interrupted.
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
