# Sourced by each CLI adapter: checks the mounted skills and links them into a CLI's skill root.
SKILLS_DIR="${SANDBOX_SKILLS_DIR:-/run/ai-sandbox/skills}"
SKILLS=()
if [[ -n "${SANDBOX_SKILLS:-}" ]]; then
  IFS=',' read -ra SKILLS <<< "${SANDBOX_SKILLS}"
  # The host checks names too; here they become path components.
  skill_name_re='^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$'
  for skill in "${SKILLS[@]}"; do
    if [[ ! "${skill}" =~ ${skill_name_re} || ! -f "${SKILLS_DIR}/${skill}/SKILL.md" ]]; then
      echo "[ai-sandbox] ERROR: skill \"${skill}\" is invalid or not mounted." >&2
      exit 2
    fi
  done
fi

# Idempotent on a persistent home, and never replaces what the agent put there itself.
link_skills() {
  local root="$1" skill
  mkdir -p "${root}"
  for skill in "${SKILLS[@]}"; do
    if [[ -e "${root}/${skill}" && ! -L "${root}/${skill}" ]]; then
      echo "[ai-sandbox] ERROR: ${root}/${skill} exists and is not a skill link." >&2
      exit 2
    fi
    ln -sfn "${SKILLS_DIR}/${skill}" "${root}/${skill}"
  done
}
