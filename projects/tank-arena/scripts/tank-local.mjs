import { execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { parseEnv } from "node:util";
import { pathToFileURL } from "node:url";
import { diskFloor, LOCAL_EXPERIMENT_ID, lockWorkspace, memoryReserveGb, readMemInfo, Runner } from "./eval-runner.mjs";
import { createLiteLLMSandbox } from "./eval-litellm.mjs";

const home = os.homedir();

function socketPath() {
  if (!process.env.XDG_RUNTIME_DIR) throw new Error("Run inside your Linux user session.");
  return path.join(process.env.XDG_RUNTIME_DIR, "tank-local", "approval.sock");
}

async function approve(id) {
  if (!LOCAL_EXPERIMENT_ID.test(id)) throw new Error("Supply the experiment ID from the Console, not the environment URL.");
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

async function localSandbox(config, catalog) {
  if (catalog) {
    // Named profiles must never inherit credentials, executable paths or endpoints from another session.
    const source = process.env.EVAL_LOCAL_PROFILE ? config : process.env;
    const { LITELLM_BASE_URL, LITELLM_API_KEY_FILE, AI_SANDBOX_IMAGE_PREFIX, AI_SANDBOX_IMAGE_TAG } = source;
    let messages;
    if (catalog === "--mixed-catalog") {
      const file = source.EVAL_LOCAL_MESSAGES_CLIENT;
      if (!file || !path.isAbsolute(file) || !fs.lstatSync(file).isFile()) {
        throw new Error("Mixed mode requires the absolute path of a trusted host Messages client.");
      }
      messages = await import(pathToFileURL(file).href);
      if (typeof messages.send !== "function" || typeof messages.listModels !== "function") {
        throw new Error("The host Messages client must export send() and listModels().");
      }
    }
    return createLiteLLMSandbox({
      LITELLM_BASE_URL, LITELLM_API_KEY_FILE, AI_SANDBOX_IMAGE_PREFIX, AI_SANDBOX_IMAGE_TAG,
      EVAL_LOCAL_RUNNER_TOKEN: config.EVAL_LOCAL_RUNNER_TOKEN
    }, { catalog: true, messages });
  }
  if (config.EVAL_LOCAL_MODE === "fixture") {
    const { createFixture } = await import("./eval-fixture.mjs");
    return createFixture();
  }
  if (config.EVAL_LOCAL_MODE !== "litellm") throw new Error("Choose fixture or litellm in runner.env.");
  return createLiteLLMSandbox(config);
}

async function serve(catalog = false) {
  const profile = process.env.EVAL_LOCAL_PROFILE;
  if (profile && !/^[a-z][a-z0-9-]{0,31}$/.test(profile)) throw new Error("Invalid Local Runner profile.");
  const file = path.join(home, ".config/tank-local", `${profile || "runner"}.env`);
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.uid !== process.getuid() || stat.mode & 0o077) {
    throw new Error("runner.env must be a private, user-owned file (chmod 600).");
  }
  const config = parseEnv(fs.readFileSync(file, "utf8"));
  const workspaceRoot = path.join(home, ".local/share/tank-local", profile ? `workspaces-${profile}` : "workspaces");
  process.on("exit", lockWorkspace(fs, workspaceRoot));
  const runner = new Runner({
    target: "local", runnerId: config.EVAL_LOCAL_RUNNER_ID, token: config.EVAL_LOCAL_RUNNER_TOKEN,
    serverUrl: config.TANK_ARENA_URL, workspaceRoot, historyRoot: config.EVAL_SESSION_ROOT,
    sandbox: await localSandbox(config, catalog),
    memInfo: readMemInfo, memoryReserveGb: memoryReserveGb(config.EVAL_MEMORY_RESERVE_GB),
    ...diskFloor(config.EVAL_MIN_FREE_GB, config.EVAL_FREE_SPACE_PATHS)
  });

  // The systemd runtime directory is owner-only. There is no TCP control port or stored approval queue.
  let active;
  const control = http.createServer((req, res) => {
    const id = req.url.slice(1);
    if (req.method !== "POST" || !LOCAL_EXPERIMENT_ID.test(id)) return res.writeHead(400).end();
    if (active || runner.shutdown.signal.aborted) return res.writeHead(409).end();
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
  const catalogRefresh = setInterval(() => {
    void runner.refreshCapabilities();
    void runner.settleBills();
  }, 10000);
  await stopped;
  control.close();
  clearInterval(heartbeat);
  clearInterval(catalogRefresh);
  await active;
  await runner.sandbox.close?.();
}

async function main([command, id, ...rest]) {
  if (command === "approve" && !rest.length) return approve(id);
  if (!id && command === "serve") return serve();
  if (command === "serve" && ["--litellm-catalog", "--mixed-catalog"].includes(id) && !rest.length) return serve(id);
  if (!id && ["start", "stop", "status"].includes(command)) {
    execFileSync("systemctl", ["--user", "--no-pager", command, "tank-local.service"], { stdio: "inherit" });
    return;
  }
  throw new Error("Usage: tank-local start | stop | status | approve <experiment-id> | serve [--litellm-catalog|--mixed-catalog]");
}

main(process.argv.slice(2)).catch(err => {
  console.error("[tank-local]", ["ENOENT", "ECONNREFUSED"].includes(err.code) && process.argv[2] === "approve"
    ? "Start the Local Runner before approving an experiment." : err.message);
  process.exit(1);
});
