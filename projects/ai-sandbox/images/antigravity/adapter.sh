#!/usr/bin/env bash
set -euo pipefail

if [[ "${1:-}" == "--version" ]]; then
  exec agy --version
fi

export GEMINI_API_KEY="${LLM_SESSION_TOKEN}"
export GOOGLE_GEMINI_BASE_URL="${LLM_PROXY_URL%/}"

# Configure Antigravity CLI for headless API-key mode (no Google OAuth required)
AGY_DIR="${HOME}/.gemini/antigravity-cli"
mkdir -p "${AGY_DIR}"
node -e '
const fs = require("node:fs");
const path = require("node:path");
const settingsPath = path.join(process.env.HOME, ".gemini", "antigravity-cli", "settings.json");
let existing = {};
try {
  existing = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
} catch {
  existing = {};
}
const trusted = Array.isArray(existing.trustedWorkspaces) ? existing.trustedWorkspaces : [];
if (!trusted.includes("/workspace")) trusted.push("/workspace");
const merged = {
  ...existing,
  modelProvider: "gemini",
  trustedWorkspaces: trusted,
};
fs.writeFileSync(settingsPath, JSON.stringify(merged, null, 2));
'

# Strip optional provider prefix (e.g. github-copilot/gemini-4-neon -> gemini-4-neon) for agy slug matching
AGY_MODEL="${SANDBOX_MODEL##*/}"
ARGS=(--model "${AGY_MODEL}")

if [[ -n "${SANDBOX_REASONING_EFFORT:-}" ]]; then
  AGY_EFFORT="${SANDBOX_REASONING_EFFORT}"
  if [[ "${AGY_EFFORT}" == "minimal" ]]; then
    AGY_EFFORT="low"
  fi
  ARGS+=(--effort "${AGY_EFFORT}")
fi

if [[ "${SANDBOX_READ_ONLY}" == "true" ]]; then
  ARGS+=(--mode plan)
elif [[ "${SANDBOX_ALLOW_ALL}" == "true" ]]; then
  # Docker container is already the isolation boundary; avoid --mode auto which tries nested user namespaces
  ARGS+=(--dangerously-skip-permissions)
else
  ARGS+=(--mode accept-edits)
fi

if [[ -n "${SANDBOX_EXTRA_ARGS:-}" ]]; then
  while IFS= read -r -d '' arg; do
    ARGS+=("$arg")
  done < <(node -e 'const a = JSON.parse(process.env.SANDBOX_EXTRA_ARGS || "[]"); for (const x of a) process.stdout.write(String(x) + "\0");')
fi

if [[ -n "${SANDBOX_PROMPT:-}" ]]; then
  ARGS+=(-p "${SANDBOX_PROMPT}")
fi

exec agy "${ARGS[@]}" "$@"
