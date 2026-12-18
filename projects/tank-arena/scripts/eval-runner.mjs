import crypto from "node:crypto";
import nodeFs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createExperimentBudget } from "./eval-budget.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");
const AI_SANDBOX_INDEX = path.resolve(REPO_ROOT, "projects/ai-sandbox/src/index.mjs");

const TRANSIENT_SANDBOX_CRASH_RE =
  /messages_translation_error|unexpected error occurred during streaming|upstream_stream_read_error|stream was interrupted|UND_ERR_BODY_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|Body Timeout Error|Headers Timeout Error|connection.?closed|ECONNRESET|ETIMEDOUT|socket hang up|\b(?:429|500|502|503|504)\b/i;

function isTransientSandboxCrash(runResult) {
  if (!runResult || typeof runResult.exitCode !== "number" || runResult.exitCode === 0 || runResult.timedOut) {
    return false;
  }
  return TRANSIENT_SANDBOX_CRASH_RE.test(`${runResult.stderr || ""}\n${runResult.stdout || ""}`);
}

function mergeSandboxSummaries(first, second) {
  if (!first) return second;
  if (!second) return first;
  const u1 = first.usage || {};
  const u2 = second.usage || {};
  const inputTokens = (u1.inputTokens || 0) + (u2.inputTokens || 0);
  const cacheReadTokens = (u1.cacheReadTokens || 0) + (u2.cacheReadTokens || 0);
  const c1 = first.cost || {};
  const c2 = second.cost || {};
  const knownSource = (s) => s === "header" || s === "litellm_model_info" || s === "mixed";
  const costSource =
    knownSource(c1.source) && knownSource(c2.source)
      ? c1.source === c2.source ? c1.source : "mixed"
      : knownSource(c2.source) && (c1.source === "no_inference" || !c1.source)
        ? c2.source
        : knownSource(c1.source) && (c2.source === "no_inference" || !c2.source)
          ? c1.source
          : "unavailable";
  return {
    ...second,
    usage: {
      inputTokens,
      outputTokens: (u1.outputTokens || 0) + (u2.outputTokens || 0),
      cacheReadTokens,
      reasoningTokens: (u1.reasoningTokens || 0) + (u2.reasoningTokens || 0),
      cacheHitRate: inputTokens > 0 ? Number(((cacheReadTokens / inputTokens) * 100).toFixed(2)) : 0
    },
    cost: {
      ...c2,
      source: costSource,
      totalUsd:
        Number.isFinite(c1.totalUsd) && Number.isFinite(c2.totalUsd)
          ? Number((c1.totalUsd + c2.totalUsd).toFixed(8))
          : null
    },
    effortsObserved: Array.from(new Set([...(first.effortsObserved || []), ...(second.effortsObserved || [])]))
  };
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

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

const TRANSIENT_HTTP = new Set([429, 502, 503, 504]);
const TRANSIENT_NETWORK = new Set([
  "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH",
  "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"
]);

function transientTransportError(err) {
  if (err.name === "TimeoutError" || err.name === "AbortError") return true;
  const code = err.cause?.code ?? err.code;
  return code ? TRANSIENT_NETWORK.has(code) : err instanceof TypeError && err.message === "fetch failed";
}

async function requestJson({ fetch, serverUrl, token, sleep }, urlPath, { method = "GET", body, keyed, replayable } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (keyed) headers["Idempotency-Key"] = crypto.randomUUID();

  const maxAttempts = method === "GET" || keyed || replayable ? 4 : 1;
  for (let attempt = 1; ; attempt++) {
    let res;
    try {
      res = await fetch(`${serverUrl}${urlPath}`, { method, body, headers, signal: AbortSignal.timeout(15_000) });
      if (res.ok) return await res.json();
      const data = await res.json().catch(() => null); // Gateways can return HTML.
      throw new Error(data?.error || `HTTP ${res.status} on ${urlPath}`);
    } catch (err) {
      const transient = res && !res.ok ? TRANSIENT_HTTP.has(res.status) : transientTransportError(err);
      if (!transient || attempt >= maxAttempts) throw err;
    }
    await sleep(600 * 2 ** (attempt - 1));
  }
}

async function loadSandboxModule() {
  return import(pathToFileURL(AI_SANDBOX_INDEX).href);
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
  rivals
}) {
  const envApi = `${serverUrl}/api/env/${envId}`;
  const isTactical = variant === "tactical-fog";
  // An operator may switch the active guide after the Runner assigns promptVersion.
  const guideUrl = `${envApi}/prompts/${encodeURIComponent(promptVersion)}?format=text`;

  if (round === 1) {
    return [
      `NON-INTERACTIVE HEADLESS BENCHMARK RUN (Round 1 Cold-Start).`,
      `Do NOT ask the user questions or wait for confirmation — complete development, validation, sparring, and final HTTP submission autonomously.`,
      ``,
      `1. Read the assigned rules and contract first: curl -fsS '${guideUrl}'`,
      `2. Write your ${isTactical ? "decideSquad" : "decide"} strategy into ./strategy.js inside your current workspace.`,
      `3. Validate via POST ${envApi}/strategies/validate (gameVariant="${variant}") until report.valid === true.`,
      `4. Spar via POST ${envApi}/strategies/sparring (gameVariant="${variant}") against built-ins only. Compare both seats and keep time for submission.`,
      `5. Submit directly to POST ${envApi}/strategies with EXACT metadata:`,
      `   - gameVariant: "${variant}"`,
      `   - name: "${task.strategyName}"`,
      `   - model: "${task.model}"`,
      `   - author: "AutoEval"`,
      `   - agentHarness: "${task.cli}"`,
      `   - promptVersion: "${promptVersion}"`,
      `   - description: concise summary of your algorithm`,
      `   - code: full contents of ./strategy.js`,
      `6. Print receipt.id and the final sparring result.`
    ].join("\n");
  }

  const replayFields = isTactical
    ? "replay.tacticalFrames, replay.tacticalArena and replay.tacticalRules (offline only; live observations are fog-limited)"
    : "replay.frames, replay.arena and replay.rules";
  return [
    `NON-INTERACTIVE HEADLESS BENCHMARK RUN (Round ${round} Black-Box Iteration).`,
    `Do NOT ask the user questions or wait for confirmation — diagnose, improve, validate, spar, and submit autonomously.`,
    ``,
    `[Iteration Context]`,
    `- Environment: ${envId} (blindMode: competitor source code is hidden and sparring against rivals is disabled by the server; your own previous strategy is placed at ./strategy.js and a read-only copy at ./prev-strategy.js)`,
    `- Game Variant: ${variant}`,
    `- Parent Strategy ID: ${parentStrategyId}`,
    `- Previous Tournament: "${prevTournamentName}" (${prevTournamentId})`,
    `- Tournament Standings & Match List: GET ${envApi}/tournaments/${prevTournamentId}`,
    `- Post-Mortem Analysis: GET ${envApi}/strategies/${parentStrategyId}/analysis?tournamentId=${prevTournamentId}`,
    `- Match Replays: GET ${envApi}/matches/<MATCH_ID>. Inspect ${replayFields} and replay.actionTape when available.`,
    ``,
    `[Required Steps]`,
    `1. Use this assigned guide and promptVersion even if analysis links to a newer version: curl -fsS '${guideUrl}'`,
    `2. Fetch the tournament standings and your analysis. Inspect relevant loss/draw replays from the official tournament to diagnose rival tactics and your own weaknesses (tip: summarize large replay JSONs with a quick node script instead of printing raw JSON to stdout).`,
    `3. Improve ./strategy.js to fix the diagnosed weaknesses.`,
    `4. Validate via POST ${envApi}/strategies/validate (gameVariant="${variant}") until report.valid === true.`,
    `5. Spar via POST ${envApi}/strategies/sparring (gameVariant="${variant}") against built-in benchmarks (omit opponentIds) and against your own previous version by passing baselineCode: fs.readFileSync("prev-strategy.js","utf8") (or selfPlay: true). Do NOT pass rival strategy IDs in opponentIds (HTTP 403 in blindMode).`,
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
    `7. Print receipt.id and the final sparring result.`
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

async function waitForTournament(apiJson, sleep, envId, tournamentId) {
  while (true) {
    await sleep(3000);
    const { tournament } = await apiJson(`/api/env/${envId}/tournaments/${tournamentId}`);
    const { experiment } = await apiJson(`/api/env/${envId}/eval`);
    if (isTerminal(experiment.status)) return { experiment };
    if (isTerminal(tournament.status)) return { tournament };
  }
}

async function executeExperiment(exp, runner) {
  const { sandbox: sandboxMod, apiJson, serverUrl, workspaceRoot, fs, sleep, now, logger } = runner;
  const timestamp = () => new Date(now()).toISOString();
  let terminal = false;
  const budget = createExperimentBudget(exp);
  let interruptedDuringRun = false;
  const observe = (experiment) => {
    if (isTerminal(experiment?.status)) {
      if (experiment.status === "failed" && exp.rounds.some(r => r.tasks.some(t => t.status === "coding"))) {
        interruptedDuringRun = true;
      }
      terminal = true;
      exp.status = experiment.status;
      exp.errorMessage = experiment.errorMessage ?? null;
    }
  };
  runner.observeActive = observe;

  const postState = async () => {
    try {
      const res = await apiJson(`/api/eval/runner/${exp.id}/state`, {
        method: "POST",
        replayable: true,
        body: JSON.stringify({ experiment: exp })
      });
      observe(res.experiment);
    } catch (err) {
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

  // Fetch active prompt versions for this isolated env
  const spec = await apiJson(`${envApi}/games/${exp.gameVariant}/spec`);
  const initialPromptVersion = spec.activePromptVersion;
  const iteratePromptVersion = spec.activeIteratePromptVersion;

  let prevTournament = null;

  for (let rIdx = 0; rIdx < exp.rounds.length; rIdx++) {
    if (terminal) break;
    const roundObj = exp.rounds[rIdx];
    if (roundObj.status === "completed") continue;
    if (rIdx > 0 && !prevTournament) {
      const previousId = exp.rounds[rIdx - 1].tournamentId;
      const { tournament } = await apiJson(`${envApi}/tournaments/${previousId}`);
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

    const promptVersion = round === 1 ? initialPromptVersion : iteratePromptVersion;
    const rivalsFromPrev = prevTournament
      ? prevTournament.standings.map((s) => s.strategyId)
      : [];

    // Execute all competitor sandboxes in this round with configured concurrency
    let failure;
    const queued = roundObj.tasks.filter(task => task.status === "queued");
    await runPool(queued, exp.concurrency, async (task) => {
      if (terminal) return;

      // A champion seat alone isn't an iteration: require this competitor's last round submission.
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

      if (budget.exhausted()) return;
      task.parentStrategyId = parent?.strategyId ?? null;

      const workDir = path.join(expRoot, `round-${round}`, task.competitorKey);
      fs.mkdirSync(workDir, { recursive: true });
      let parentCode = null;
      if (task.parentStrategyId) {
        try {
          const { id, code } = await apiJson(`/api/eval/runner/strategies/${task.parentStrategyId}/code`);
          if (terminal) return;
          if (id !== task.parentStrategyId || typeof code !== "string" || !code.trim()) {
            throw new Error("Missing or mismatched registered strategy code.");
          }
          fs.writeFileSync(path.join(workDir, "strategy.js"), code, "utf8");
          fs.writeFileSync(path.join(workDir, "prev-strategy.js"), code, "utf8");
          parentCode = code;
        } catch (err) {
          task.status = "failed";
          task.costUsd = 0;
          task.error = `Cannot seed parent ${task.parentStrategyId}: ${err.message}`;
          task.finishedAt = timestamp();
          await pushState();
          return;
        }
      }
      const summaryOut = path.join(workDir, "sandbox-summary.json");
      const logOutPath = path.join(workDir, "agent.log");

      const beforeList = await apiJson(`${envApi}/games/${exp.gameVariant}/strategies`);
      if (terminal || budget.exhausted()) return;
      const beforeIds = new Set(beforeList.strategies.map((s) => s.id));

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
        rivals: rivalsFromPrev
      });

      task.status = "coding";
      await pushState();
      if (terminal) {
        task.costUsd = 0;
        return;
      }
      // A peer may have settled a bill while the state acknowledgement was in flight.
      if (budget.exhausted()) {
        task.status = "queued";
        await pushState();
        return;
      }
      task.startedAt = timestamp();
      const t0 = now();
      const billing = budget.startTask();
      let runResult = null;
      let mergedSummary = null;
      try {
        for (let attempt = 0; attempt < 2; attempt++) {
          const attemptPrompt =
            attempt === 0
              ? promptText
              : `Your previous attempt was interrupted by a transient upstream API/streaming error. Inspect any existing ./strategy.js in this workspace, complete remaining validation/sparring, and submit your final strategy now.\n\n${promptText}`;
          runResult = await sandboxMod.runSandbox({
            onInferenceCost: billing.onInferenceCost,
            cli: task.cli,
            model: task.model,
            allowedModels: [task.model],
            reasoningEffort: task.reasoningEffort,
            allowAll: true,
            network: "open",
            workspace: workDir,
            tags: ["tank-arena", `eval:${exp.id}`, `round:${round}`],
            summaryOut,
            timeoutSec: exp.timeoutSec,
            captureOutput: true,
            quiet: true,
            prompt: attemptPrompt
          });
          if (runResult && (runResult.stdout || runResult.stderr)) {
            const entry = `=== attempt=${attempt + 1} exitCode=${runResult.exitCode} timedOut=${Boolean(runResult.timedOut)} ===\n--- STDOUT ---\n${runResult.stdout || ""}\n--- STDERR ---\n${runResult.stderr || ""}\n`;
            if (attempt === 0) fs.writeFileSync(logOutPath, entry, "utf8");
            else fs.appendFileSync(logOutPath, `\n${entry}`, "utf8");
          }
          mergedSummary = mergeSandboxSummaries(mergedSummary, runResult);
          if (attempt === 0 && !terminal && !budget.exhausted() && isTransientSandboxCrash(runResult)) {
            logger.error(
              `[eval-runner] Transient upstream crash for ${task.strategyName} (exit=${runResult.exitCode}); retrying once in 5s preserving workspace.`
            );
            await sleep(5000);
            if (!terminal && !budget.exhausted()) continue;
          }
          break;
        }
      } catch (err) {
        task.error = err instanceof Error ? err.message : String(err);
        logger.error(`[eval-runner] Sandbox error for ${task.strategyName}:`, task.error);
      }

      task.durationSec = Math.round((now() - t0) / 1000);
      task.finishedAt = timestamp();

      // Read telemetry summary directly from runSandbox result (with summaryOut file fallback)
      let sum = mergedSummary;
      if (!sum && fs.existsSync(summaryOut)) {
        try {
          sum = JSON.parse(fs.readFileSync(summaryOut, "utf8"));
        } catch (err) {
          logger.error(`[eval-runner] Cannot read summary for ${task.strategyName}:`, err.message);
        }
      }
      task.costUsd = billing.finish(sum);
      let cacheReadTokens = null;
      let reasoningTokens = null;
      if (sum) {
        task.inputTokens = sum.usage?.inputTokens ?? null;
        task.outputTokens = sum.usage?.outputTokens ?? null;
        cacheReadTokens = sum.usage?.cacheReadTokens ?? null;
        reasoningTokens = sum.usage?.reasoningTokens ?? null;
        task.cacheHitRate = sum.usage?.cacheHitRate ?? null;
        task.effortsObserved = Array.isArray(sum.effortsObserved) ? sum.effortsObserved : [];
      }

      // Report metering even if the user cancelled while the sandbox was running.
      await pushState();
      if (terminal) return;

      // Strictly match newly submitted strategy by exact assigned strategyName to avoid cross-competitor races!
      const afterList = await apiJson(`${envApi}/games/${exp.gameVariant}/strategies`);
      if (terminal) return;
      const newlySubmitted = afterList.strategies.find(
        (s) => !beforeIds.has(s.id) && s.name.toLowerCase() === task.strategyName.toLowerCase()
      );

      let finalStrategyId = newlySubmitted?.id || null;
      const agentCrashed = Boolean(runResult && typeof runResult.exitCode === "number" && runResult.exitCode !== 0 && !runResult.timedOut);
      if (!finalStrategyId && agentCrashed) {
        const stderrHint = (runResult?.stderr || "").trim().split(/\r?\n/).filter(Boolean).slice(-1)[0] || "";
        task.error = stderrHint
          ? `Agent crashed (exit=${runResult.exitCode}): ${stderrHint.slice(0, 220)}`
          : `Agent crashed with exit code ${runResult.exitCode} without submitting a strategy.`;
      } else if (!finalStrategyId) {
        try {
          const localCode = readChangedStrategy(fs, workDir, parentCode, logger);
          if (localCode) {
            // Registration is not keyed. Never retry an ambiguous create.
            const sub = await apiJson(`${envApi}/strategies`, {
              method: "POST",
              body: JSON.stringify({
                gameVariant: exp.gameVariant,
                name: task.strategyName,
                model: task.model,
                author: "AutoEval",
                agentHarness: task.cli,
                promptVersion,
                parentStrategyId: task.parentStrategyId || undefined,
                basedOnTournamentId: prevTournament?.id || undefined,
                iterationNotes: round > 1 ? `Round ${round} automated iteration` : "",
                description: `AutoEval R${round} (${task.cli} / ${task.model})`,
                code: localCode
              })
            });
            finalStrategyId = sub.strategy?.id || null;
          } else if (parentCode && !task.error) {
            task.error = runResult?.timedOut
              ? `Timed out after ${exp.timeoutSec}s without modifying strategy.js.`
              : "Agent exited without modifying parent strategy.js.";
          }
        } catch (subErr) {
          task.error = `Fallback submit failed: ${subErr instanceof Error ? subErr.message : String(subErr)}`;
        }
      }

      if (terminal) return;
      if (finalStrategyId) {
        task.strategyId = finalStrategyId;
        task.status = "submitted";
        task.error = null;
        task.summary = `Submitted ${task.strategyName} (${finalStrategyId})${runResult?.timedOut ? " [after timeout fallback]" : ""}`;
        // Attach telemetry to the strategy record
        await apiJson(`/api/eval/runner/strategies/${finalStrategyId}/telemetry`, {
          method: "POST",
          replayable: true,
          body: JSON.stringify({
            telemetry: {
              costUsd: task.costUsd,
              inputTokens: task.inputTokens,
              outputTokens: task.outputTokens,
              cacheReadTokens,
              reasoningTokens,
              cacheHitRate: task.cacheHitRate,
              reasoningEffort: task.reasoningEffort,
              effortsObserved: task.effortsObserved,
              buildDurationSec: task.durationSec
            }
          })
        }).catch((err) => logger.error(`[eval-runner] Telemetry failed for ${finalStrategyId}:`, err.message));
      } else {
        task.status = "failed";
        if (!task.error) task.error = "Agent exited without submitting a valid strategy.";
      }

      await pushState();
    }, (err) => {
      if (terminal) logger.error(`[eval-runner] Error while stopping ${exp.id}:`, err);
      else failure = err;
      terminal = true;
    });

    await writes.catch(err => { failure ??= err; });
    if (failure && exp.status === "running") {
      roundObj.status = "failed";
      roundObj.finishedAt = timestamp();
      throw failure;
    }
    if (terminal) break;

    // Pause only after draining every started process. The checkpoint contains
    // the submitted IDs, and no other runner can claim it until the user resumes.
    if (roundObj.tasks.some(task => task.status === "queued")) {
      roundObj.status = "awaiting_budget";
      exp.status = "awaiting_budget";
      await pushState();
      return;
    }

    // Launch round tournament among all submitted strategies in this round (+ prev round champion anchor on R2+)
    const roundStrategyIds = roundObj.tasks.filter((t) => t.status === "submitted").map((t) => t.strategyId).filter(Boolean);
    if (round > 1 && prevTournament?.standings?.[0]?.strategyId) {
      const anchor = prevTournament.standings[0].strategyId;
      if (!roundStrategyIds.includes(anchor)) roundStrategyIds.push(anchor);
    }

    if (roundStrategyIds.length < 2) {
      roundObj.status = "failed";
      roundObj.finishedAt = timestamp();
      exp.status = "failed";
      exp.errorMessage = `Round ${round} produced fewer than 2 valid strategies (${roundStrategyIds.length}).`;
      await pushState();
      return;
    }

    roundObj.status = "tournament";
    roundObj.tournamentName = `${exp.name} — Round ${round}`;
    await pushState();
    if (terminal) break;

    const tourRes = await apiJson(`${envApi}/tournaments`, {
      method: "POST",
      keyed: true,
      body: JSON.stringify({
        name: roundObj.tournamentName,
        strategyIds: roundStrategyIds,
        mode: "1v1",
        seedCount: exp.seedCount,
        swapSeats: exp.swapSeats
      })
    });
    roundObj.tournamentId = tourRes.tournament.id;
    await pushState();
    if (terminal) break;

    const { tournament: finishedTour, experiment } = await waitForTournament(apiJson, sleep, exp.envId, roundObj.tournamentId);
    if (experiment) {
      observe(experiment);
      break;
    }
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
        if (task.status === "queued" || task.status === "coding") task.status = "cancelled";
      }
    }
    await postState();
  } else if (interruptedDuringRun) {
    await postState();
  } else if (!terminal) {
    exp.status = "completed";
    await pushState();
  }
}

export class Runner {
  constructor({
    sandbox, runnerId, serverUrl, workspaceRoot, token = "",
    fetch = globalThis.fetch, fs = nodeFs, sleep = delay, now = Date.now, logger = console
  }) {
    this.sandbox = sandbox;
    this.runnerId = runnerId;
    this.serverUrl = serverUrl;
    this.workspaceRoot = workspaceRoot;
    this.fs = fs;
    this.now = now;
    this.logger = logger;
    this.sleep = sleep;
    this.apiJson = requestJson.bind(null, { fetch, serverUrl, token, sleep });
    this.activeEvalId = null;
    this.modelClis = {};
    this.clis = [];
  }

  async refreshCapabilities() {
    try {
      const list = await this.sandbox.listModels();
      this.modelClis = Object.fromEntries(
        list.filter((m) => m.id && Array.isArray(m.clis) && m.clis.length).map((m) => [m.id, m.clis])
      );
    } catch (err) {
      this.logger.error("[eval-runner] listModels failed:", err.message);
    }
    try {
      const doc = await this.sandbox.runDoctor();
      this.clis = this.sandbox.SUPPORTED_CLIS.filter((cli) => doc.images?.[cli]?.present);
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
          hostname: os.hostname(),
          models: Object.keys(this.modelClis),
          modelClis: this.modelClis,
          clis: this.clis,
          busy: Boolean(this.activeEvalId),
          activeEvalId: this.activeEvalId
        })
      });
      if (activeExperiment && activeExperiment.id === this.activeEvalId) {
        this.observeActive?.(activeExperiment);
      }
    } catch (err) {
      this.logger.error("[eval-runner] heartbeat error:", err.message);
    }
  }

  async start() {
    await this.refreshCapabilities();
    this.logger.log(
      `[eval-runner:${this.runnerId}] Online -> ${this.serverUrl} (${Object.keys(this.modelClis).length} coding models, clis=[${this.clis.join(",")}], workspace=${this.workspaceRoot})`
    );
    await this.sendHeartbeat();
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

  async pollOnce() {
    const { experiment: exp } = await this.apiJson("/api/eval/runner/claim", {
      method: "POST",
      keyed: true,
      body: JSON.stringify({ runnerId: this.runnerId })
    });
    if (!exp || exp.status !== "running") return exp ?? null;

    this.activeEvalId = exp.id;
    await this.sendHeartbeat();
    this.logger.log(`[eval-runner:${this.runnerId}] Claimed experiment ${exp.id} (${exp.name})`);
    try {
      await executeExperiment(exp, this);
      this.logger.log(`[eval-runner:${this.runnerId}] Finished experiment ${exp.id} status=${exp.status} cost=$${exp.totalCostUsd}`);
    } catch (err) {
      this.logger.error(`[eval-runner:${this.runnerId}] Experiment ${exp.id} crashed:`, err);
      if (exp.status !== "running" || err instanceof StateWriteError) throw err;
      exp.status = "failed";
      exp.errorMessage = err instanceof Error ? err.message : String(err);
      const { experiment } = await this.apiJson(`/api/eval/runner/${exp.id}/state`, {
        method: "POST",
        replayable: true,
        body: JSON.stringify({ experiment: exp })
      });
      if (isTerminal(experiment?.status)) return experiment;
    } finally {
      this.observeActive = null;
      this.activeEvalId = null;
      await this.sendHeartbeat();
    }
    return exp;
  }
}

async function main() {
  const runner = new Runner({
    sandbox: await loadSandboxModule(),
    serverUrl: (process.env.TANK_ARENA_URL || "https://tank.ai.jingtao.fun").replace(/\/+$/, ""),
    token: (process.env.COMPUTE_WORKER_TOKEN || "").trim(),
    runnerId: (process.env.EVAL_RUNNER_ID || `eval-${os.hostname()}`).trim(),
    workspaceRoot: process.env.EVAL_WORKSPACE_ROOT || path.join(os.homedir(), ".cache", "tank-arena-eval")
  });
  const pollMs = Math.max(2000, Number(process.env.EVAL_POLL_MS || 4000));
  const heartbeatMs = Math.max(5000, Number(process.env.EVAL_HEARTBEAT_MS || 10000));
  await runner.start();
  setInterval(() => runner.sendHeartbeat(), heartbeatMs);
  setInterval(() => runner.refreshCapabilities(), 300_000);

  while (true) {
    try {
      if (await runner.pollOnce()) continue;
    } catch (err) {
      console.error("[eval-runner] poll error:", err.message);
    }
    await delay(pollMs);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error("[eval-runner] fatal:", err);
    process.exit(1);
  });
}
