# VM Initialization Scripts

Numbered shell scripts for server provisioning. Run them in order on a fresh Ubuntu VM.

## Scripts

| Script | Description | Requires Root |
| --- | --- | --- |
| `00-set-swap.sh` | Configure swap space | Yes |
| `01-install-software.sh` | Install basic system tools (htop, vim, git, etc.), Python pip, pipx, and GitHub CLI | Yes |
| `02-install-docker.sh` | Install Docker CE and Docker Compose V2 plugin | Yes |
| `03-set-env.sh` | Set server environment variables in `/etc/environment` | Yes |
| `04-install-python-tools.sh` | Install Python tools (router-maestro) using pipx | No |
| `05-install-azure-cli.sh` | Install Azure CLI for managing Azure resources via Managed Identity | Yes |
| `06-install-model-gateway.sh` | Optional private model gateway files and user unit, without starting it | No |

## Usage

```bash
# Run system scripts as root
sudo bash 00-set-swap.sh --size 4096
sudo bash 01-install-software.sh
sudo bash 02-install-docker.sh
sudo bash 03-set-env.sh --domain example.com --email admin@example.com

# Run user-level scripts as normal user
bash 04-install-python-tools.sh
```

## Installed Tools

**System-level (01-install-software.sh):**
- Basic tools: htop, vim, git, curl, etc.
- `python3-pip` - Python package installer
- `pipx` - Python applications in isolated environments
- `gh` - GitHub CLI

**User-level (04-install-python-tools.sh):**
- `router-maestro` - Multi-model LLM router with OpenAI-compatible API

**Azure CLI (05-install-azure-cli.sh):**
- `az` - Azure CLI for resource management
- Uses VM Managed Identity for authentication (no secrets needed)

## Verification

```bash
# Verify installations
gh --version
python3 -m pip --version
pipx --version
router-maestro --version
az --version
```

## Shared Library

`lib/common.sh` provides shared functions used by all scripts:

- `require_root` - Exit if not running as root
- `check_flag <name>` - Check if a step has already been executed
- `set_flag <name>` - Mark a step as completed

## Script Conventions

- **Shebang**: `#!/usr/bin/env bash`
- **Safety**: All scripts use `set -euo pipefail`
- **Idempotency**: Flag-based execution prevents double-runs
- **Numbering**: Prefix indicates execution order (00, 01, 02, etc.)

## Next Steps

After running initialization scripts:
1. Deploy Docker services: [../docker-services/](../docker-services/)
2. Configure host services: [../host-services/](../host-services/)

---

[← Back to VM Infrastructure](../)
