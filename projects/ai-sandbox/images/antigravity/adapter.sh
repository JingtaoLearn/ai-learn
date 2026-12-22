#!/usr/bin/env bash
set -euo pipefail

if [[ "${1:-}" == "--version" ]]; then
  exec agy --version
fi
source "$(dirname "${BASH_SOURCE[0]}")/skills.sh"

export GEMINI_API_KEY="${LLM_SESSION_TOKEN}"
export GOOGLE_GEMINI_BASE_URL="${LLM_PROXY_URL%/}"

# Configure Antigravity CLI for headless API-key mode (no Google OAuth required)
AGY_DIR="${HOME}/.gemini/antigravity-cli"
mkdir -p "${AGY_DIR}"
if [[ ${#SKILLS[@]} -gt 0 ]]; then link_skills "${AGY_DIR}/skills"; fi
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

# Kept for the host's transcript copy only; Antigravity conversations are never resumed.
if [[ -n "${SANDBOX_HISTORY:-}" ]]; then
  ln -s /session-history "${AGY_DIR}/brain"
fi

# Strip optional provider prefix (e.g. github-copilot/gemini-4-neon -> gemini-4-neon) for agy slug matching
AGY_MODEL="${SANDBOX_MODEL##*/}"
ARGS=(--model "${AGY_MODEL}")

if [[ -n "${SANDBOX_REASONING_EFFORT:-}" ]]; then
  AGY_EFFORT="${SANDBOX_REASONING_EFFORT}"
  if [[ "${AGY_EFFORT}" == "minimal" ]]; then
    AGY_EFFORT="low"
  fi
  # agy exits on an effort its catalog lacks for the model (gemini-4-neon has no "max"):
  # use the highest level it lists that does not exceed the request.
  AGY_EFFORT="$({ agy models 2>/dev/null || true; } | AGY_MODEL="${AGY_MODEL}" AGY_EFFORT="${AGY_EFFORT}" node -e '
const levels = ["low", "medium", "high", "xhigh", "max"];
const { AGY_MODEL: model, AGY_EFFORT: wanted } = process.env;
const offered = require("node:fs").readFileSync(0, "utf8").split("\n")
  .map((line) => line.split("\t")[0].trim())
  .filter((id) => id.startsWith(`${model}-`))
  .map((id) => id.slice(model.length + 1));
const fit = levels.slice(0, levels.indexOf(wanted) + 1).filter((level) => offered.includes(level)).pop();
process.stdout.write(fit || wanted);
')"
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
