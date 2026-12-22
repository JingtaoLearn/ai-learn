#!/usr/bin/env bash
set -euo pipefail

if [[ "${1:-}" == "--version" ]]; then
  exec claude --version
fi
source "$(dirname "${BASH_SOURCE[0]}")/skills.sh"

export ANTHROPIC_BASE_URL="${LLM_PROXY_URL%/}"
export ANTHROPIC_AUTH_TOKEN="${LLM_SESSION_TOKEN}"
unset ANTHROPIC_API_KEY

export ANTHROPIC_MODEL="${SANDBOX_MODEL}"
export ANTHROPIC_DEFAULT_SONNET_MODEL="${SANDBOX_MODEL}"
export ANTHROPIC_DEFAULT_OPUS_MODEL="${SANDBOX_MODEL}"
export ANTHROPIC_DEFAULT_HAIKU_MODEL="${SANDBOX_MODEL}"
export ANTHROPIC_SMALL_FAST_MODEL="${SANDBOX_MODEL}"

export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
export CLAUDE_CODE_GATEWAY_HINT_HEADERS=1
export DISABLE_TELEMETRY=1
export DISABLE_ERROR_REPORTING=1
export DISABLE_AUTOUPDATER=1

# Pre-seed minimal onboarding state in ephemeral home so headless runs never block
mkdir -p "${HOME}/.claude"
# Claude Code writes into ~/.claude/skills itself, so only the linked skills are read-only.
if [[ ${#SKILLS[@]} -gt 0 ]]; then
  link_skills "${HOME}/.claude/skills"
  # The listing budget is 1% of the window; under it Claude Code drops mounted skills' descriptions.
  export SLASH_COMMAND_TOOL_CHAR_BUDGET="${SLASH_COMMAND_TOOL_CHAR_BUDGET:-40000}"
fi
if [[ ! -f "${HOME}/.claude.json" ]]; then
  cat > "${HOME}/.claude.json" <<'EOF'
{"hasCompletedOnboarding":true,"theme":"dark"}
EOF
fi

ARGS=(--model "${SANDBOX_MODEL}")
if [[ -n "${SANDBOX_HISTORY:-}" ]]; then
  ln -s /session-history "${HOME}/.claude/projects"
  if [[ "$SANDBOX_HISTORY" == "resume" ]]; then ARGS+=(--continue); fi
fi

if [[ -n "${SANDBOX_REASONING_EFFORT:-}" ]]; then
  ARGS+=(--effort "${SANDBOX_REASONING_EFFORT}")
fi

if [[ "${SANDBOX_READ_ONLY}" == "true" ]]; then
  ARGS+=(--permission-mode plan --allowedTools "Read,Glob,Grep")
elif [[ "${SANDBOX_ALLOW_ALL}" == "true" ]]; then
  ARGS+=(--dangerously-skip-permissions)
else
  ARGS+=(--permission-mode default)
fi

if [[ -n "${SANDBOX_EXTRA_ARGS:-}" ]]; then
  while IFS= read -r -d '' arg; do
    ARGS+=("$arg")
  done < <(node -e 'const a = JSON.parse(process.env.SANDBOX_EXTRA_ARGS || "[]"); for (const x of a) process.stdout.write(String(x) + "\0");')
fi

if [[ -n "${SANDBOX_PROMPT:-}" ]]; then
  ARGS+=(-p "${SANDBOX_PROMPT}")
fi

exec claude "${ARGS[@]}" "$@"
