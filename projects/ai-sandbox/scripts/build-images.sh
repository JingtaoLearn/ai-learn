#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

PREFIX="${AI_SANDBOX_IMAGE_PREFIX:-}"
TAG="${AI_SANDBOX_IMAGE_TAG:-latest}"

image_ref() {
  local name="$1"
  if [[ -n "${PREFIX}" ]]; then
    echo "${PREFIX%/}/ai-sandbox-${name}:${TAG}"
  else
    echo "ai-sandbox-${name}:${TAG}"
  fi
}

BASE_REF="$(image_ref base)"

build_base() {
  echo "==> Building ${BASE_REF}"
  docker build \
    -f "${PROJECT_DIR}/images/base/Dockerfile" \
    -t "${BASE_REF}" \
    "${PROJECT_DIR}"
}

build_cli() {
  local cli="$1"
  local ref
  ref="$(image_ref "${cli}")"
  if ! docker image inspect "${BASE_REF}" >/dev/null 2>&1; then
    build_base
  fi
  echo "==> Building ${ref} (FROM ${BASE_REF})"
  docker build \
    -f "${PROJECT_DIR}/images/${cli}/Dockerfile" \
    --build-arg "BASE_IMAGE=${BASE_REF}" \
    -t "${ref}" \
    "${PROJECT_DIR}"
}

TARGETS=("$@")
if [[ ${#TARGETS[@]} -eq 0 ]]; then
  TARGETS=("all")
fi

BUILT_BASE=false
for target in "${TARGETS[@]}"; do
  case "${target}" in
    all)
      if [[ "${BUILT_BASE}" == "false" ]]; then
        build_base
        BUILT_BASE=true
      fi
      for cli in claude codex copilot pi antigravity grok; do
        build_cli "${cli}"
      done
      ;;
    base)
      build_base
      BUILT_BASE=true
      ;;
    claude|codex|copilot|pi|antigravity|grok)
      build_cli "${target}"
      ;;
    *)
      echo "Unknown target: ${target}. Expected one of: all, base, claude, codex, copilot, pi, antigravity, grok" >&2
      exit 1
      ;;
  esac
done

echo "==> Done."
