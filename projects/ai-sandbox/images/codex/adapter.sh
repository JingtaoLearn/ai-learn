#!/usr/bin/env bash
set -euo pipefail

if [[ "${1:-}" == "--version" ]]; then
  exec codex --version
fi

export CODEX_HOME="${HOME}/.codex"
mkdir -p "${CODEX_HOME}"

# Generate ephemeral Codex config pointing exclusively at the host credential proxy
node -e '
const fs = require("node:fs");
const path = require("node:path");
const model = process.env.SANDBOX_MODEL;
const baseUrl = process.env.LLM_PROXY_URL.replace(/\/+$/, "") + "/v1";
const wireOverride = process.env.SANDBOX_WIRE_API || "auto";
const wireApi = wireOverride === "completions" ? "chat" : "responses";
const effort = process.env.SANDBOX_REASONING_EFFORT || "";
const lines = [
  `model = ${JSON.stringify(model)}`,
  `model_provider = "litellm"`,
  `web_search = "disabled"`,
];
if (effort) {
  lines.push(`model_reasoning_effort = ${JSON.stringify(effort)}`);
}
lines.push(
  "",
  "[model_providers.litellm]",
  `name = "LiteLLM Sandbox Proxy"`,
  `base_url = ${JSON.stringify(baseUrl)}`,
  `env_key = "LLM_SESSION_TOKEN"`,
  `wire_api = ${JSON.stringify(wireApi)}`,
  ""
);
fs.writeFileSync(path.join(process.env.CODEX_HOME, "config.toml"), lines.join("\n"));
'

EXTRA=()
if [[ -n "${SANDBOX_EXTRA_ARGS:-}" ]]; then
  while IFS= read -r -d '' arg; do
    EXTRA+=("$arg")
  done < <(node -e 'const a = JSON.parse(process.env.SANDBOX_EXTRA_ARGS || "[]"); for (const x of a) process.stdout.write(String(x) + "\0");')
fi

if [[ -n "${SANDBOX_PROMPT:-}" ]]; then
  ARGS=(exec --skip-git-repo-check --model "${SANDBOX_MODEL}")
  if [[ "${SANDBOX_READ_ONLY}" == "true" ]]; then
    ARGS+=(--sandbox read-only)
  elif [[ "${SANDBOX_ALLOW_ALL}" == "true" ]]; then
    ARGS+=(--dangerously-bypass-approvals-and-sandbox)
  else
    ARGS+=(--sandbox workspace-write)
  fi
  if [[ -n "${SANDBOX_HISTORY:-}" ]]; then
    ln -s /session-history "${CODEX_HOME}/sessions"
    if [[ "$SANDBOX_HISTORY" == "resume" ]]; then ARGS+=(resume --last); fi
  fi
  exec codex "${ARGS[@]}" "${EXTRA[@]}" "$@" "${SANDBOX_PROMPT}"
else
  ARGS=(--model "${SANDBOX_MODEL}")
  if [[ "${SANDBOX_READ_ONLY}" == "true" ]]; then
    ARGS+=(--sandbox read-only -a on-request)
  elif [[ "${SANDBOX_ALLOW_ALL}" == "true" ]]; then
    ARGS+=(--dangerously-bypass-approvals-and-sandbox)
  else
    ARGS+=(--sandbox workspace-write -a on-request)
  fi
  exec codex "${ARGS[@]}" "${EXTRA[@]}" "$@"
fi
