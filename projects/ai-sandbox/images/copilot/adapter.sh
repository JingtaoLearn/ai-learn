#!/usr/bin/env bash
set -euo pipefail

if [[ "${1:-}" == "--version" ]]; then
  exec copilot --version
fi
source "$(dirname "${BASH_SOURCE[0]}")/skills.sh"

export COPILOT_HOME="${HOME}/.copilot"
mkdir -p "${COPILOT_HOME}"

export COPILOT_OFFLINE=true
export COPILOT_AUTO_UPDATE=false
export COPILOT_PROVIDER_TYPE=openai
export COPILOT_PROVIDER_BASE_URL="${LLM_PROXY_URL%/}/v1"
export COPILOT_PROVIDER_API_KEY="${LLM_SESSION_TOKEN}"
export COPILOT_MODEL="${SANDBOX_MODEL}"
# COPILOT_HOME hides ~/.agents/skills from Copilot; this adds the mounted skills' parent directory.
if [[ ${#SKILLS[@]} -gt 0 ]]; then export COPILOT_SKILLS_DIRS="${SKILLS_DIR}"; fi

if [[ "${SANDBOX_WIRE_API}" == "messages" ]]; then
  export COPILOT_PROVIDER_TYPE=anthropic
  export COPILOT_PROVIDER_BASE_URL="${LLM_PROXY_URL%/}"
  unset COPILOT_PROVIDER_WIRE_API
elif [[ "${SANDBOX_WIRE_API}" == "completions" ]]; then
  export COPILOT_PROVIDER_WIRE_API="completions"
elif [[ "${SANDBOX_WIRE_API}" == "responses" ]]; then
  export COPILOT_PROVIDER_WIRE_API="responses"
elif [[ "${SANDBOX_MODEL}" == *-chat || "${SANDBOX_MODEL,,}" == *gemini* ]]; then
  export COPILOT_PROVIDER_WIRE_API="completions"
else
  export COPILOT_PROVIDER_WIRE_API="responses"
fi

ARGS=(--model "${SANDBOX_MODEL}")
if [[ -n "${SANDBOX_HISTORY:-}" ]]; then
  ln -s /session-history "${COPILOT_HOME}/session-state"
  if [[ "$SANDBOX_HISTORY" == "resume" ]]; then ARGS+=(--continue); fi
fi

if [[ -n "${SANDBOX_REASONING_EFFORT:-}" ]]; then
  ARGS+=(--reasoning-effort "${SANDBOX_REASONING_EFFORT}")
fi

if [[ "${SANDBOX_READ_ONLY}" == "true" ]]; then
  ARGS+=(--deny-tool write --deny-tool shell)
elif [[ "${SANDBOX_ALLOW_ALL}" == "true" ]]; then
  export COPILOT_ALLOW_ALL=true
  ARGS+=(--allow-all)
fi

if [[ -n "${SANDBOX_EXTRA_ARGS:-}" ]]; then
  while IFS= read -r -d '' arg; do
    ARGS+=("$arg")
  done < <(node -e 'const a = JSON.parse(process.env.SANDBOX_EXTRA_ARGS || "[]"); for (const x of a) process.stdout.write(String(x) + "\0");')
fi

if [[ -n "${SANDBOX_PROMPT:-}" ]]; then
  ARGS+=(--no-ask-user -p "${SANDBOX_PROMPT}")
fi

exec copilot "${ARGS[@]}" "$@"
