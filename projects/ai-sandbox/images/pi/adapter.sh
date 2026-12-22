#!/usr/bin/env bash
set -euo pipefail

if [[ "${1:-}" == "--version" ]]; then
  exec pi --version
fi
source "$(dirname "${BASH_SOURCE[0]}")/skills.sh"

mkdir -p "${HOME}/.pi/agent"

# Generate ephemeral models.json exposing only allowed models via the host credential proxy
node -e '
const fs = require("node:fs");
const path = require("node:path");
const baseUrl = process.env.LLM_PROXY_URL.replace(/\/+$/, "") + "/v1";
const primary = process.env.SANDBOX_MODEL;
const rawAllowed = (process.env.SANDBOX_ALLOWED_MODELS || primary)
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const modelSet = new Set([primary, ...rawAllowed.filter((m) => m !== "*")]);
const wireOverride = process.env.SANDBOX_WIRE_API || "auto";

const inferApi = (id) => {
  if (wireOverride === "messages") return "anthropic-messages";
  if (wireOverride === "completions") return "openai-completions";
  if (wireOverride === "responses") return "openai-responses";
  if (id.endsWith("-chat")) return "openai-completions";
  return "openai-responses";
};

// Group by wire API so each model uses the right LiteLLM endpoint and its full native limits
let modelLimits = {};
try {
  modelLimits = JSON.parse(process.env.SANDBOX_MODEL_LIMITS || "{}");
} catch {
  modelLimits = {};
}
const byApi = new Map();
for (const id of modelSet) {
  const api = inferApi(id);
  const lim = modelLimits[id] || {};
  const contextWindow = Number(lim.contextWindow) > 0 ? Number(lim.contextWindow) : 1000000;
  const maxTokens = Number(lim.maxTokens) > 0 ? Number(lim.maxTokens) : 65536;
  if (!byApi.has(api)) byApi.set(api, []);
  const isReasoning = !id.endsWith("-chat");
  byApi.get(api).push({
    id,
    name: id,
    reasoning: isReasoning,
    ...(api === "anthropic-messages" ? { compat: { forceAdaptiveThinking: true } } : {}),
    ...(isReasoning ? { thinkingLevelMap: { xhigh: "xhigh", max: "max" } } : {}),
    input: ["text"],
    contextWindow,
    maxTokens,
  });
}

const primaryApi = inferApi(primary);
const providers = {};
for (const [api, models] of byApi.entries()) {
  const providerName = api === primaryApi ? "litellm" : `litellm-${api}`;
  providers[providerName] = {
    baseUrl: api === "anthropic-messages" ? process.env.LLM_PROXY_URL.replace(/\/+$/, "") : baseUrl,
    api,
    apiKey: "$LLM_SESSION_TOKEN",
    authHeader: true,
    models,
  };
}

const config = { providers };
fs.writeFileSync(path.join(process.env.HOME, ".pi", "agent", "models.json"), JSON.stringify(config, null, 2));

// Disable undici 300s default HTTP idle timeout (pi#3715) so long-thinking models never drop mid-stream,
// and give built-in transient retry generous headroom.
const settingsPath = path.join(process.env.HOME, ".pi", "agent", "settings.json");
let settings = {};
try {
  settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
} catch {
  settings = {};
}
settings.httpIdleTimeoutMs = 0;
settings.retry = {
  ...(settings.retry && typeof settings.retry === "object" ? settings.retry : {}),
  enabled: true,
  maxRetries: 5,
  baseDelayMs: 3000,
  maxAgentDelayMs: 60000,
};
fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
'

ARGS=(--provider litellm --model "${SANDBOX_MODEL}")

if [[ -n "${SANDBOX_REASONING_EFFORT:-}" ]]; then
  PI_THINKING="${SANDBOX_REASONING_EFFORT}"
  if [[ "${PI_THINKING}" == "none" ]]; then
    PI_THINKING="off"
  fi
  ARGS+=(--thinking "${PI_THINKING}")
fi

if [[ -n "${SANDBOX_PI_PROFILE:-}" ]]; then
  if [[ "${SANDBOX_ALLOW_ALL}" != true || "${SANDBOX_READ_ONLY}" == true || -z "${SANDBOX_HISTORY:-}" ||
        -n "${SANDBOX_EXTRA_ARGS:-}" || $# -ne 0 ]]; then
    echo "Invalid Pi profile launch options." >&2
    exit 2
  fi
  # Capture the exit status before splitting: a failed policy must never fall through to plain Pi.
  profile_args="$(node /opt/sandbox/pi/launch-profile.mjs)"
  mapfile -t selected <<< "$profile_args"
  ARGS+=("${selected[@]}")
elif [[ "${SANDBOX_READ_ONLY}" == "true" ]]; then
  ARGS+=(--tools read,grep,find,ls)
elif [[ "${SANDBOX_ALLOW_ALL}" == "true" ]]; then
  ARGS+=(--tools read,bash,edit,write,grep,find,ls)
else
  ARGS+=(--tools read,edit,write,grep,find,ls)
fi
# An explicit --skill loads even after a profile's --no-skills.
for skill in "${SKILLS[@]}"; do
  ARGS+=(--skill "${SKILLS_DIR}/${skill}")
done

if [[ -n "${SANDBOX_EXTRA_ARGS:-}" ]]; then
  while IFS= read -r -d '' arg; do
    ARGS+=("$arg")
  done < <(node -e 'const a = JSON.parse(process.env.SANDBOX_EXTRA_ARGS || "[]"); for (const x of a) process.stdout.write(String(x) + "\0");')
fi

if [[ -n "${SANDBOX_PROMPT:-}" ]]; then
  if [[ -n "${SANDBOX_HISTORY:-}" ]]; then
    ARGS+=(--session-dir /session-history)
    if [[ "$SANDBOX_HISTORY" == "resume" ]]; then ARGS+=(--continue); fi
  else
    ARGS+=(--no-session)
  fi
  ARGS+=(-p "${SANDBOX_PROMPT}")
fi

exec pi "${ARGS[@]}" "$@"
