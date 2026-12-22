#!/usr/bin/env bash
set -euo pipefail

if [[ "${1:-}" == "--version" ]]; then
  exec grok --version
fi
source "$(dirname "${BASH_SOURCE[0]}")/skills.sh"

mkdir -p "${HOME}/.grok"

# Generate ephemeral ~/.grok/config.toml routing strictly through the host credential proxy
node -e '
const fs = require("node:fs");
const path = require("node:path");
const model = process.env.SANDBOX_MODEL;
const baseUrl = process.env.LLM_PROXY_URL.replace(/\/+$/, "") + "/v1";
const wireOverride = process.env.SANDBOX_WIRE_API || "auto";
const apiBackend =
  wireOverride === "completions" || (wireOverride === "auto" && model.endsWith("-chat"))
    ? "chat_completions"
    : "responses";

let limits = {};
try {
  const map = JSON.parse(process.env.SANDBOX_MODEL_LIMITS || "{}");
  limits = map[model] || {};
} catch {
  limits = {};
}
const contextWindow = Number.isFinite(limits.contextWindow) && limits.contextWindow > 0 ? limits.contextWindow : 200000;
const maxTokens = Number.isFinite(limits.maxTokens) && limits.maxTokens > 0 ? limits.maxTokens : 65536;

const lines = [
  "[cli]",
  "auto_update = false",
  "",
  "[features]",
  "telemetry = false",
  "feedback = false",
  "remote_fetch = false",
  "",
  "[models]",
  `default = ${JSON.stringify(model)}`,
  "max_retries = 8",
  "inference_idle_timeout_secs = 600",
  "",
  `[model.${JSON.stringify(model)}]`,
  `model = ${JSON.stringify(model)}`,
  `base_url = ${JSON.stringify(baseUrl)}`,
  `name = ${JSON.stringify(model)}`,
  "env_key = \"LLM_SESSION_TOKEN\"",
  `api_backend = ${JSON.stringify(apiBackend)}`,
  ...(apiBackend === "responses"
    ? [
        "supports_reasoning_effort = true",
        "reasoning_efforts = [\"low\", \"medium\", \"high\", \"xhigh\", \"max\"]",
      ]
    : []),
  `context_window = ${Math.floor(contextWindow)}`,
  `max_completion_tokens = ${Math.floor(maxTokens)}`,
  ""
];
if (process.env.SANDBOX_SKILLS) {
  lines.push("[skills]", `paths = [${JSON.stringify(process.env.SANDBOX_SKILLS_DIR || "/run/ai-sandbox/skills")}]`, "");
}
fs.writeFileSync(path.join(process.env.HOME, ".grok", "config.toml"), lines.join("\n"));
'

ARGS=(-m "${SANDBOX_MODEL}" --no-alt-screen --no-memory --sandbox disabled --disable-web-search)
# Kept for the host's transcript copy only; Grok sessions are never resumed.
if [[ -n "${SANDBOX_HISTORY:-}" ]]; then
  ln -s /session-history "${HOME}/.grok/sessions"
fi

# "max" passes through: a model that tops out lower clamps it upstream (grok-4.7 answers xhigh).
if [[ -n "${SANDBOX_REASONING_EFFORT:-}" ]]; then
  GROK_EFFORT="${SANDBOX_REASONING_EFFORT}"
  if [[ "${GROK_EFFORT}" == "minimal" ]]; then
    GROK_EFFORT="low"
  fi
  ARGS+=(--reasoning-effort "${GROK_EFFORT}")
fi

if [[ "${SANDBOX_READ_ONLY}" == "true" ]]; then
  ARGS+=(--permission-mode plan)
elif [[ "${SANDBOX_ALLOW_ALL}" == "true" ]]; then
  ARGS+=(--always-approve)
else
  ARGS+=(--permission-mode acceptEdits)
fi

if [[ -n "${SANDBOX_EXTRA_ARGS:-}" ]]; then
  while IFS= read -r -d '' arg; do
    ARGS+=("$arg")
  done < <(node -e 'const a = JSON.parse(process.env.SANDBOX_EXTRA_ARGS || "[]"); for (const x of a) process.stdout.write(String(x) + "\0");')
fi

if [[ -n "${SANDBOX_PROMPT:-}" ]]; then
  ARGS+=(-p "${SANDBOX_PROMPT}")
fi

exec grok "${ARGS[@]}" "$@"
