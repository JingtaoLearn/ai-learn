import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");
const AI_SANDBOX_INDEX = path.resolve(REPO_ROOT, "projects/ai-sandbox/src/index.mjs");

const SERVER_URL = (process.env.TANK_ARENA_URL || "https://tank.ai.jingtao.fun").replace(/\/+$/, "");
const WORKER_TOKEN = (process.env.COMPUTE_WORKER_TOKEN || "").trim();
const RUNNER_ID = (process.env.EVAL_RUNNER_ID || `eval-${os.hostname()}`).trim();
const WORKSPACE_ROOT =
  process.env.EVAL_WORKSPACE_ROOT || path.join(os.homedir(), ".cache", "tank-arena-eval");
const POLL_MS = Math.max(2000, Number(process.env.EVAL_POLL_MS || 4000));
const HEARTBEAT_MS = Math.max(5000, Number(process.env.EVAL_HEARTBEAT_MS || 10000));

function findWorkspaceStrategyFile(workDir) {
  const rootFile = path.join(workDir, "strategy.js");
  if (fs.existsSync(rootFile) && fs.statSync(rootFile).isFile()) {
    return rootFile;
  }
  const candidates = [];
  const walk = (dir, depth) => {
    if (depth > 3) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name === "node_modules" || ent.name.startsWith(".")) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile() && ent.name === "strategy.js") {
        try {
          candidates.push({ full, mtimeMs: fs.statSync(full).mtimeMs });
        } catch {
          // ignore
        }
      }
    }
  };
  walk(workDir, 0);
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates[0].full;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function apiJson(urlPath, init = {}, maxAttempts = 4) {
  const headers = { ...(init.headers || {}) };
  if (WORKER_TOKEN) headers.Authorization = `Bearer ${WORKER_TOKEN}`;
  if (init.body !== undefined) headers["Content-Type"] = "application/json";

  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetch(`${SERVER_URL}${urlPath}`, { ...init, headers });
      const data = await res.json().catch(() => ({}));
      if (res.ok) return data;
      const retryable = res.status === 502 || res.status === 503 || res.status === 504 || res.status === 429;
      const err = new Error(data.error || `HTTP ${res.status} on ${urlPath}`);
      if (!retryable || attempt === maxAttempts) throw err;
      lastErr = err;
    } catch (err) {
      if (attempt === maxAttempts) throw err;
      lastErr = err;
    }
    await sleep(Math.min(8000, 600 * Math.pow(2, attempt - 1)));
  }
  throw lastErr;
}

function sha256Text(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

async function loadSandboxModule() {
  return import(pathToFileURL(AI_SANDBOX_INDEX).href);
}

function buildHeadlessPrompt({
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
  const envApi = `${SERVER_URL}/api/env/${envId}`;
  const isTactical = variant === "tactical-fog";

  if (round === 1) {
    const guideUrl = `${envApi}/games/${variant}/llms.txt`;
    return [
      `NON-INTERACTIVE HEADLESS BENCHMARK RUN (Round 1 Cold-Start).`,
      `Do NOT ask the user questions or wait for confirmation — complete development, validation, sparring, and final HTTP submission autonomously.`,
      ``,
      `1. Read the full game rules & contract first via curl: ${guideUrl}`,
      `2. Write your strategy into ./strategy.js inside your current workspace.`,
      `3. Validate via POST ${envApi}/strategies/validate (gameVariant="${variant}") until report.valid === true.`,
      `4. Spar via POST ${envApi}/strategies/sparring (gameVariant="${variant}") against the built-in benchmarks and iterate until strong and fast.`,
      `5. Submit directly to POST ${envApi}/strategies with EXACT metadata:`,
      `   - gameVariant: "${variant}"`,
      `   - name: "${task.strategyName}"`,
      `   - model: "${task.model}"`,
      `   - author: "AutoEval"`,
      `   - agentHarness: "${task.cli}"`,
      `   - promptVersion: "${promptVersion}"`,
      `   - description: concise summary of your algorithm`,
      `   - code: full contents of ./strategy.js`,
      `6. Print the returned strategy id in your final message.`
    ].join("\n");
  }

  const guideUrl = `${envApi}/games/${variant}/llms-iterate.txt`;
  const rivalIdsJson = JSON.stringify([parentStrategyId, ...rivals.filter((r) => r !== parentStrategyId).slice(0, 3)].filter(Boolean));
  return [
    `NON-INTERACTIVE HEADLESS BENCHMARK RUN (Round ${round} Black-Box Iteration).`,
    `Do NOT ask the user questions or wait for confirmation — diagnose, improve, validate, spar, and submit autonomously.`,
    ``,
    `[Iteration Context]`,
    `- Environment: ${envId} (blindMode: competitor source code is hidden; your own previous strategy code is already placed at ./strategy.js)`,
    `- Game Variant: ${variant}`,
    `- Parent Strategy ID: ${parentStrategyId}`,
    `- Previous Tournament: "${prevTournamentName}" (${prevTournamentId})`,
    `- Tournament Standings & Match List: GET ${envApi}/tournaments/${prevTournamentId}`,
    `- Post-Mortem Analysis: GET ${envApi}/strategies/${parentStrategyId}/analysis?tournamentId=${prevTournamentId}`,
    `- Raw Match Replays (full map walls/bushes/depots + per-tick actionTape + combat events): GET ${envApi}/matches/<MATCH_ID>`,
    ``,
    `[Required Steps]`,
    `1. Read ${guideUrl} first.`,
    `2. Fetch the tournament standings, your post-mortem analysis, and raw match replays of your losses/draws to diagnose concrete failure modes.`,
    `3. Improve ./strategy.js to fix the diagnosed weaknesses.`,
    `4. Validate via POST ${envApi}/strategies/validate (gameVariant="${variant}") until report.valid === true.`,
    `5. Spar via POST ${envApi}/strategies/sparring (gameVariant="${variant}", opponentIds=${rivalIdsJson}, seeds=[101, 202, 303], swapSeats=true) until you decisively beat your parent and improve vs rivals.`,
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
    `7. Print the returned strategy id in your final message.`
  ].join("\n");
}

async function runPool(items, limit, fn) {
  let idx = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (idx < items.length) {
      const cur = items[idx++];
      await fn(cur);
    }
  });
  await Promise.all(workers);
}

async function waitForTournament(envId, tournamentId, expId) {
  while (true) {
    await sleep(3000);
    const { tournament } = await apiJson(`/api/env/${envId}/tournaments/${tournamentId}`);
    if (tournament.status === "completed" || tournament.status === "failed") {
      return tournament;
    }
    const latest = await apiJson(`/api/env/${envId}/eval`).catch(() => null);
    if (latest?.experiment?.status === "cancelled") {
      throw new Error("Experiment cancelled by user.");
    }
  }
}

async function executeExperiment(exp, sandboxMod) {
  const pushState = async () => {
    const res = await apiJson(`/api/eval/runner/${exp.id}/state`, {
      method: "POST",
      body: JSON.stringify({ experiment: exp })
    });
    if (res.experiment?.status === "cancelled") {
      exp.status = "cancelled";
    }
  };

  const envApi = `/api/env/${exp.envId}`;
  const expRoot = path.join(WORKSPACE_ROOT, exp.id);
  fs.mkdirSync(expRoot, { recursive: true });

  // Fetch active prompt versions for this isolated env
  const spec = await apiJson(`${envApi}/games/${exp.gameVariant}/spec`);
  const initialPromptVersion = spec.activePromptVersion;
  const iteratePromptVersion = spec.activeIteratePromptVersion;

  // Track each competitor's latest submitted strategyId & local workspace code across rounds
  const latestByComp = new Map(); // compKey -> { strategyId, codePath }
  let prevTournament = null;

  for (let rIdx = 0; rIdx < exp.rounds.length; rIdx++) {
    if (exp.status === "cancelled") break;
    const roundObj = exp.rounds[rIdx];
    const round = roundObj.round;
    exp.currentRound = round;
    roundObj.status = "coding";
    roundObj.startedAt = new Date().toISOString();
    await pushState();

    const promptVersion = round === 1 ? initialPromptVersion : iteratePromptVersion;
    const rivalsFromPrev = prevTournament
      ? prevTournament.standings.map((s) => s.strategyId)
      : [];

    // Execute all competitor sandboxes in this round with configured concurrency
    await runPool(roundObj.tasks, exp.concurrency, async (task) => {
      if (exp.status === "cancelled") {
        task.status = "cancelled";
        return;
      }
      if (exp.totalCostUsd >= exp.maxTotalCostUsd) {
        task.status = "failed";
        task.error = `Skipped: experiment reached maxTotalCostUsd ($${exp.maxTotalCostUsd}).`;
        return;
      }

      const prevInfo = latestByComp.get(task.competitorKey);
      if (round > 1 && !prevInfo) {
        task.status = "failed";
        task.error = "No parent strategy from previous round to iterate from.";
        await pushState();
        return;
      }

      task.parentStrategyId = prevInfo?.strategyId || null;
      task.status = "coding";
      task.startedAt = new Date().toISOString();
      await pushState();

      const workDir = path.join(expRoot, `round-${round}`, task.competitorKey);
      fs.mkdirSync(workDir, { recursive: true });
      let parentCodeHash = null;
      if (round > 1 && prevInfo?.codePath && fs.existsSync(prevInfo.codePath)) {
        const prevSrc = fs.readFileSync(prevInfo.codePath, "utf8");
        fs.writeFileSync(path.join(workDir, "strategy.js"), prevSrc, "utf8");
        parentCodeHash = sha256Text(prevSrc);
      }
      const summaryOut = path.join(workDir, "sandbox-summary.json");
      const logOutPath = path.join(workDir, "agent.log");

      const beforeList = await apiJson(`${envApi}/games/${exp.gameVariant}/strategies`);
      const beforeIds = new Set(beforeList.strategies.map((s) => s.id));

      const promptText = buildHeadlessPrompt({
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

      const t0 = Date.now();
      let runResult = null;
      try {
        runResult = await sandboxMod.runSandbox({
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
          prompt: promptText
        });
        if (runResult && (runResult.stdout || runResult.stderr)) {
          fs.writeFileSync(
            logOutPath,
            `=== exitCode=${runResult.exitCode} timedOut=${Boolean(runResult.timedOut)} ===\n--- STDOUT ---\n${runResult.stdout || ""}\n--- STDERR ---\n${runResult.stderr || ""}\n`,
            "utf8"
          );
        }
      } catch (err) {
        task.error = err instanceof Error ? err.message : String(err);
      }

      task.durationSec = Math.round((Date.now() - t0) / 1000);
      task.finishedAt = new Date().toISOString();

      // Read telemetry summary directly from runSandbox result (with summaryOut file fallback)
      let sum = runResult;
      if (!sum && fs.existsSync(summaryOut)) {
        try {
          sum = JSON.parse(fs.readFileSync(summaryOut, "utf8"));
        } catch {
          sum = null;
        }
      }
      let cacheReadTokens = null;
      let reasoningTokens = null;
      if (sum) {
        task.costUsd = typeof sum.cost?.totalUsd === "number" ? Number(sum.cost.totalUsd.toFixed(6)) : null;
        task.inputTokens = sum.usage?.inputTokens ?? null;
        task.outputTokens = sum.usage?.outputTokens ?? null;
        cacheReadTokens = sum.usage?.cacheReadTokens ?? null;
        reasoningTokens = sum.usage?.reasoningTokens ?? null;
        task.cacheHitRate = sum.usage?.cacheHitRate ?? null;
        task.effortsObserved = Array.isArray(sum.effortsObserved) ? sum.effortsObserved : [];
        if (typeof task.costUsd === "number") {
          exp.totalCostUsd = Number((exp.totalCostUsd + task.costUsd).toFixed(6));
        }
      }

      // Strictly match newly submitted strategy by exact assigned strategyName to avoid cross-competitor races!
      const afterList = await apiJson(`${envApi}/games/${exp.gameVariant}/strategies`);
      const newlySubmitted = afterList.strategies.find(
        (s) => !beforeIds.has(s.id) && s.name.toLowerCase() === task.strategyName.toLowerCase()
      );

      let finalStrategyId = newlySubmitted?.id || null;
      const localCodePath = findWorkspaceStrategyFile(workDir);

      // Safe fallback submit: only submit if file exists AND (in R2+) was genuinely modified from parent!
      if (!finalStrategyId && localCodePath && fs.existsSync(localCodePath)) {
        const localCode = fs.readFileSync(localCodePath, "utf8");
        const localHash = sha256Text(localCode);
        const unchangedFromParent = round > 1 && parentCodeHash && localHash === parentCodeHash;
        if (unchangedFromParent) {
          task.error = runResult?.timedOut
            ? `Timed out after ${exp.timeoutSec}s without modifying strategy.js.`
            : "Agent exited without modifying parent strategy.js.";
        } else {
          try {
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
          } catch (subErr) {
            task.error = `Fallback submit failed: ${subErr instanceof Error ? subErr.message : String(subErr)}`;
          }
        }
      }

      if (finalStrategyId) {
        task.strategyId = finalStrategyId;
        task.status = "submitted";
        task.error = null;
        task.summary = `Submitted ${task.strategyName} (${finalStrategyId})${runResult?.timedOut ? " [after timeout fallback]" : ""}`;
        // Ensure canonical ./strategy.js exists for Round 2+ seeding (even if agent POSTed directly without leaving ./strategy.js)
        const canonicalCodePath = path.join(workDir, "strategy.js");
        if (localCodePath && localCodePath !== canonicalCodePath && fs.existsSync(localCodePath)) {
          fs.copyFileSync(localCodePath, canonicalCodePath);
        } else if (!fs.existsSync(canonicalCodePath)) {
          try {
            const fetched = await apiJson(`/api/eval/runner/strategies/${finalStrategyId}/code`);
            if (fetched?.code) fs.writeFileSync(canonicalCodePath, fetched.code, "utf8");
          } catch {
            // ignore
          }
        }
        const savedCodePath = fs.existsSync(canonicalCodePath) ? canonicalCodePath : localCodePath;
        latestByComp.set(task.competitorKey, { strategyId: finalStrategyId, codePath: savedCodePath });

        // Attach telemetry to the strategy record
        await apiJson(`/api/eval/runner/strategies/${finalStrategyId}/telemetry`, {
          method: "POST",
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
        }).catch(() => {});
      } else {
        task.status = "failed";
        if (!task.error) task.error = "Agent exited without submitting a valid strategy.";
      }

      await pushState();
    });

    if (exp.status === "cancelled") {
      roundObj.status = "cancelled";
      roundObj.finishedAt = new Date().toISOString();
      await pushState();
      break;
    }

    // Launch round tournament among all submitted strategies in this round (+ prev round champion anchor on R2+)
    const roundStrategyIds = roundObj.tasks.map((t) => t.strategyId).filter(Boolean);
    if (round > 1 && prevTournament?.standings?.[0]?.strategyId) {
      const anchor = prevTournament.standings[0].strategyId;
      if (!roundStrategyIds.includes(anchor)) roundStrategyIds.push(anchor);
    }

    if (roundStrategyIds.length < 2) {
      roundObj.status = "failed";
      roundObj.finishedAt = new Date().toISOString();
      exp.status = "failed";
      exp.errorMessage = `Round ${round} produced fewer than 2 valid strategies (${roundStrategyIds.length}).`;
      await pushState();
      return;
    }

    roundObj.status = "tournament";
    roundObj.tournamentName = `${exp.name} — Round ${round}`;
    await pushState();

    const tourRes = await apiJson(`${envApi}/tournaments`, {
      method: "POST",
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

    const finishedTour = await waitForTournament(exp.envId, roundObj.tournamentId, exp.id);
    if (finishedTour.status !== "completed") {
      roundObj.status = "failed";
      roundObj.finishedAt = new Date().toISOString();
      exp.status = "failed";
      exp.errorMessage = `Round ${round} tournament failed: ${finishedTour.errorMessage || "unknown"}`;
      await pushState();
      return;
    }

    prevTournament = finishedTour;
    roundObj.status = "completed";
    roundObj.finishedAt = new Date().toISOString();
    await pushState();
  }

  if (exp.status !== "cancelled" && exp.status !== "failed") {
    exp.status = "completed";
  }
  await pushState();
}

async function main() {
  const sandboxMod = await loadSandboxModule();
  let cachedModels = [];
  let availableClis = [];
  let activeEvalId = null;

  const refreshCapabilities = async () => {
    try {
      const list = await sandboxMod.listModels();
      // Filter strictly to coding-compatible models (exclude TTS / transcription / embeddings)
      cachedModels = list.filter((m) => Array.isArray(m.clis) && m.clis.length > 0).map((m) => m.id).filter(Boolean);
    } catch (err) {
      console.error("[eval-runner] listModels failed:", err.message);
    }
    try {
      const doc = await sandboxMod.runDoctor();
      availableClis = sandboxMod.SUPPORTED_CLIS.filter((cli) => doc.images?.[cli]?.present);
    } catch (err) {
      console.error("[eval-runner] runDoctor failed:", err.message);
      if (availableClis.length === 0) availableClis = [...sandboxMod.SUPPORTED_CLIS];
    }
  };

  await refreshCapabilities();
  console.log(
    `[eval-runner:${RUNNER_ID}] Online -> ${SERVER_URL} (${cachedModels.length} coding models, clis=[${availableClis.join(",")}], workspace=${WORKSPACE_ROOT})`
  );

  const sendHeartbeat = async () => {
    try {
      await apiJson("/api/eval/runner/heartbeat", {
        method: "POST",
        body: JSON.stringify({
          runnerId: RUNNER_ID,
          hostname: os.hostname(),
          models: cachedModels,
          clis: availableClis,
          busy: Boolean(activeEvalId),
          activeEvalId
        })
      });
    } catch (err) {
      console.error("[eval-runner] heartbeat error:", err.message);
    }
  };

  await sendHeartbeat();
  // Recover any stale 'running' eval experiments left over from a prior runner restart/crash
  await apiJson("/api/eval/runner/recover", {
    method: "POST",
    body: JSON.stringify({ runnerId: RUNNER_ID })
  })
    .then((r) => {
      if (r.recovered > 0) console.log(`[eval-runner:${RUNNER_ID}] Recovered ${r.recovered} interrupted experiment(s).`);
    })
    .catch(() => {});

  setInterval(sendHeartbeat, HEARTBEAT_MS);
  setInterval(refreshCapabilities, 300_000);

  while (true) {
    try {
      const claimed = await apiJson("/api/eval/runner/claim", {
        method: "POST",
        body: JSON.stringify({ runnerId: RUNNER_ID })
      });
      if (claimed.experiment) {
        const exp = claimed.experiment;
        activeEvalId = exp.id;
        await sendHeartbeat();
        console.log(
          `[eval-runner:${RUNNER_ID}] Claimed experiment ${exp.id} (${exp.name}) env=${exp.envId.slice(0, 12)}… variant=${exp.gameVariant} rounds=${exp.totalRounds}`
        );
        try {
          await executeExperiment(exp, sandboxMod);
          console.log(`[eval-runner:${RUNNER_ID}] Finished experiment ${exp.id} status=${exp.status} cost=$${exp.totalCostUsd}`);
        } catch (err) {
          console.error(`[eval-runner:${RUNNER_ID}] Experiment ${exp.id} crashed:`, err);
          exp.status = "failed";
          exp.errorMessage = err instanceof Error ? err.message : String(err);
          await apiJson(`/api/eval/runner/${exp.id}/state`, {
            method: "POST",
            body: JSON.stringify({ experiment: exp })
          }).catch(() => {});
        } finally {
          activeEvalId = null;
          await sendHeartbeat();
        }
        continue;
      }
    } catch (err) {
      console.error("[eval-runner] poll error:", err.message);
    }
    await sleep(POLL_MS);
  }
}

main().catch((err) => {
  console.error("[eval-runner] fatal:", err);
  process.exit(1);
});
