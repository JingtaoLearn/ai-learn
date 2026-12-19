import { execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { parseEnv } from "node:util";
import { Runner } from "./eval-runner.mjs";
import * as sandbox from "../../ai-sandbox/src/index.mjs";

const home = os.homedir();
const experimentId = /^eval-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function socketPath() {
  if (!process.env.XDG_RUNTIME_DIR) throw new Error("Run inside your Linux user session.");
  return path.join(process.env.XDG_RUNTIME_DIR, "tank-local", "approval.sock");
}

async function approve(id) {
  if (!experimentId.test(id)) throw new Error("Supply the experiment ID from the Console, not the environment URL.");
  const req = http.request({ socketPath: socketPath(), method: "POST", path: `/${id}`, agent: false });
  req.end();
  const [res] = await once(req, "response");
  res.resume();
  if (res.statusCode !== 202) {
    throw new Error(res.statusCode === 409
      ? "Runner busy or experiment not queued here. No approval was saved."
      : "Cannot confirm the claim. Check experiment progress and the local journal.");
  }
  console.log(`Claimed ${id}. Follow progress in the Console.`);
}

async function localSandbox(config) {
  if (config.EVAL_LOCAL_MODE === "fixture") {
    const { createFixture } = await import("./eval-fixture.mjs");
    return createFixture();
  }
  const models = (config.EVAL_LOCAL_MODELS || "").split(",").map(m => m.trim()).filter(Boolean);
  if (config.EVAL_LOCAL_MODE !== "litellm" || !config.LITELLM_API_KEY || !config.LITELLM_BASE_URL ||
      !models.length || models.includes("*") || config.LITELLM_API_KEY === config.EVAL_LOCAL_RUNNER_TOKEN) {
    throw new Error("Choose fixture or configure an explicit LiteLLM endpoint, separate key and model list.");
  }
  const endpoint = new URL(config.LITELLM_BASE_URL);
  const loopback = endpoint.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname);
  if (endpoint.protocol !== "https:" && !loopback) throw new Error("LiteLLM requires HTTPS or loopback.");
  const options = {
    litellmBaseUrl: config.LITELLM_BASE_URL, litellmApiKey: config.LITELLM_API_KEY,
    imagePrefix: config.AI_SANDBOX_IMAGE_PREFIX || "", imageTag: config.AI_SANDBOX_IMAGE_TAG || "latest"
  };
  return {
    SUPPORTED_CLIS: sandbox.SUPPORTED_CLIS,
    listModels: async () => (await sandbox.listModels(options)).filter(m => models.includes(m.id)),
    runDoctor: () => sandbox.runDoctor({ ...options, imagesOnly: true }),
    runSandbox: opts => sandbox.runSandbox({ ...opts, ...options })
  };
}

async function serve() {
  const file = path.join(home, ".config/tank-local/runner.env");
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.uid !== process.getuid() || stat.mode & 0o077) {
    throw new Error("runner.env must be a private, user-owned file (chmod 600).");
  }
  const config = parseEnv(fs.readFileSync(file, "utf8"));
  const workspaceRoot = path.join(home, ".local/share/tank-local/workspaces");
  fs.mkdirSync(workspaceRoot, { recursive: true, mode: 0o700 });
  const runner = new Runner({
    target: "local", runnerId: config.EVAL_LOCAL_RUNNER_ID, token: config.EVAL_LOCAL_RUNNER_TOKEN,
    serverUrl: config.TANK_ARENA_URL, workspaceRoot, historyRoot: config.EVAL_SESSION_ROOT,
    sandbox: await localSandbox(config)
  });

  // The systemd runtime directory is owner-only. There is no TCP control port or stored approval queue.
  let active;
  const control = http.createServer((req, res) => {
    const id = req.url.slice(1);
    if (req.method !== "POST" || !experimentId.test(id)) return res.writeHead(400).end();
    if (active || runner.stopping) return res.writeHead(409).end();
    active = runner.pollOnce(id, () => res.writeHead(202).end())
      .then(() => { if (!res.headersSent) res.writeHead(409).end(); })
      .catch(err => {
        console.error("[tank-local] Approval or execution failed:", err.message);
        if (!res.headersSent) res.writeHead(502).end();
      })
      .finally(() => { active = null; });
  });

  const stopped = new Promise(resolve => {
    const stop = () => { runner.stop(); resolve(); };
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
  });
  await runner.start();
  control.listen(socketPath());
  await once(control, "listening");
  const heartbeat = setInterval(() => runner.sendHeartbeat(), 5000);
  const catalog = setInterval(() => runner.refreshCapabilities(), 10000);
  await stopped;
  control.close();
  clearInterval(heartbeat);
  clearInterval(catalog);
  await active;
  await runner.sandbox.close?.();
}

async function main([command, id, ...rest]) {
  if (command === "approve" && !rest.length) return approve(id);
  if (!id && command === "serve") return serve();
  if (!id && ["start", "stop", "status"].includes(command)) {
    execFileSync("systemctl", ["--user", "--no-pager", command, "tank-local.service"], { stdio: "inherit" });
    return;
  }
  throw new Error("Usage: tank-local start | stop | status | approve <experiment-id>");
}

main(process.argv.slice(2)).catch(err => {
  console.error("[tank-local]", ["ENOENT", "ECONNREFUSED"].includes(err.code) && process.argv[2] === "approve"
    ? "Start the Local Runner before approving an experiment." : err.message);
  process.exit(1);
});
