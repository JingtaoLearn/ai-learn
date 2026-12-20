#!/usr/bin/env bash
set -euo pipefail

# Never allow real upstream secrets if accidentally injected
unset LITELLM_API_KEY S_LITELLM_API_KEY LITELLM_MASTER_KEY

# When running with --network llm-only (--network none), bridge 127.0.0.1:4141 -> mounted Unix socket
if [[ -n "${LLM_PROXY_SOCK:-}" && -S "${LLM_PROXY_SOCK}" ]]; then
  node -e '
    const net = require("node:net");
    const relay = (port, sockPath) => net.createServer((client) => {
      const upstream = net.createConnection(sockPath);
      client.pipe(upstream);
      upstream.pipe(client);
      client.on("error", () => upstream.destroy());
      upstream.on("error", () => client.destroy());
    }).listen(port, "127.0.0.1");
    const seat = "/run/ai-sandbox/seat.sock";
    if (require("node:fs").existsSync(seat)) relay(4142, seat);
    relay(4141, process.env.LLM_PROXY_SOCK);
  ' &
  for _ in $(seq 1 40); do
    if curl -fsS http://127.0.0.1:4141/health >/dev/null 2>&1; then
      break
    fi
    sleep 0.05
  done
fi

# Allow utility invocation without requiring proxy credentials (e.g., --version or shell diagnostics)
if [[ "${1:-}" == "--shell" ]]; then
  shift
  exec /bin/bash "$@"
fi

if [[ "${1:-}" == "--adapter-version" ]]; then
  exec /opt/sandbox/adapter.sh --version
fi

# Use ephemeral writable home (tmpfs mounted at /home/sandbox) so container works under any host UID/GID
# and stays outside /tmp (required by Codex helper binary creation and Copilot native addon loading)
export HOME="${SANDBOX_HOME:-/home/sandbox}"
export XDG_CONFIG_HOME="${HOME}/.config"
export XDG_CACHE_HOME="${HOME}/.cache"
export XDG_DATA_HOME="${HOME}/.local/share"
export XDG_STATE_HOME="${HOME}/.local/state"
mkdir -p "$HOME" "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME" "$XDG_DATA_HOME" "$XDG_STATE_HOME"

# Never retain the home directory or credentials for the Runner's history-only mode.
if [[ "${SANDBOX_HISTORY:-}" == "resume" ]] &&
   [[ -z "$(find /session-history -type f -name '*.jsonl' -size +0c -print -quit)" ]]; then
  echo "[ai-sandbox] No saved conversation; resuming from workspace." >&2
  export SANDBOX_HISTORY=new
fi

if [[ -z "${LLM_PROXY_URL:-}" ]]; then
  echo "[ai-sandbox] ERROR: LLM_PROXY_URL is required." >&2
  exit 2
fi

if [[ -z "${LLM_SESSION_TOKEN:-}" ]]; then
  echo "[ai-sandbox] ERROR: LLM_SESSION_TOKEN is required." >&2
  exit 2
fi

if [[ -z "${SANDBOX_MODEL:-}" ]]; then
  echo "[ai-sandbox] ERROR: SANDBOX_MODEL is required." >&2
  exit 2
fi

export SANDBOX_ALLOW_ALL="${SANDBOX_ALLOW_ALL:-false}"
export SANDBOX_READ_ONLY="${SANDBOX_READ_ONLY:-false}"
export SANDBOX_ALLOWED_MODELS="${SANDBOX_ALLOWED_MODELS:-$SANDBOX_MODEL}"
export SANDBOX_WIRE_API="${SANDBOX_WIRE_API:-auto}"

if [[ ! -x /opt/sandbox/adapter.sh ]]; then
  echo "[ai-sandbox] ERROR: /opt/sandbox/adapter.sh not found in image." >&2
  exit 2
fi

exec /opt/sandbox/adapter.sh "$@"
