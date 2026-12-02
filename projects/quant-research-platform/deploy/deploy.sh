#!/usr/bin/env bash
# Ship this project through the ailearn hub, (re)build it on zhlearn and install the Hermes scripts.
# Usage: deploy/deploy.sh [serve|hermes|all]   (secrets live only in the remote .env files)
set -euo pipefail

target="${1:-all}"
hub="${QUANT_HUB:-jingtao-learn}"
root="$(cd "$(dirname "$0")/.." && pwd)"
bundle="$(mktemp)"
trap 'rm -f "$bundle"' EXIT
tar -C "$root" -czf "$bundle" --exclude=__pycache__ --exclude=.pytest_cache --exclude=.env \
  quant tests deploy pyproject.toml Dockerfile .dockerignore compose.yaml .env.example
scp -q "$bundle" "$hub:/tmp/quant-signal.tgz"

case "$target" in
  serve|all)
    ssh "$hub" "scp -q /tmp/quant-signal.tgz zhlearn:/tmp/quant-signal.tgz && ssh zhlearn '
      set -e; mkdir -p ~/quant-signal && tar -xzf /tmp/quant-signal.tgz -C ~/quant-signal && cd ~/quant-signal
      test -f .env || { echo \"missing ~/quant-signal/.env on zhlearn (see .env.example)\"; exit 1; }
      sudo docker compose up -d --build && sudo docker compose ps'" ;;&
  hermes|all)
    ssh "$hub" 'set -e; mkdir -p ~/quant-signal-deploy && tar -xzf /tmp/quant-signal.tgz -C ~/quant-signal-deploy deploy
      for n in quant_daily_cn quant_daily_us quant_alerts quant_train_cn quant_train_us; do
        install -m 0755 ~/quant-signal-deploy/deploy/hermes/quant_job.py ~/.hermes/scripts/$n.py
      done' ;;
  serve) ;;
  *) echo "usage: $0 [serve|hermes|all]" >&2; exit 2 ;;
esac
