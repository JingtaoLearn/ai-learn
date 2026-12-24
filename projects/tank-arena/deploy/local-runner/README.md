# Local Eval Runner

The server manages experiments, validates submissions and schedules matches. One selected Runner
executes **every** AI seat in an experiment. This is not a tournament compute worker. The workstation
connects out over HTTPS. No workstation model address or model credential is configured on the server.

## Production on the server

Use the production Compose project with its existing Console and Cloud worker credentials.
With Compose 2.24 or later, placing a private `~/.config/tank-arena/local.env` on the server
enables the optional workstation connection at the next `docker compose up -d --build`.
Use only `EVAL_LOCAL_RUNNER_ID` and `EVAL_LOCAL_RUNNER_TOKEN` in that file. Choose a non-sensitive
ID distinct from the Cloud Runner and generate a new random 32-byte hex token. Keep the file
mode 600. Omit it for Cloud-only operation. Never put a model key in that file.

Before upgrading, drain active evaluations and tournaments, back up the database and keep
the current image and Runner configuration. Stop the Cloud Runner. If using an older
optional model gateway, restore direct LiteLLM settings on the Cloud host, keep the
image and history settings and disable the old gateway when no other client needs it.
Upgrade the server first, then start the matching Cloud Runner and workstation client.

## Preview on the server

Use a separate checkout of the reviewed release. From `projects/tank-arena`, prepare a private
mode-600 file outside Git using the Preview entries in [the settings example](../../.env.example).
Set `S_DOMAIN` and `S_EMAIL` for the existing `nginx-proxy` network. Generate **three different**
random 32-byte hex values for `PREVIEW_CONSOLE_TOKEN`, `PREVIEW_WORKER_TOKEN` and
`PREVIEW_LOCAL_RUNNER_TOKEN`. Give the Runner a non-sensitive ID with `PREVIEW_LOCAL_RUNNER_ID`.
Do not reuse production data or credentials.

```bash
docker compose --env-file "$HOME/.config/tank-arena-preview/server.env" \
  -f docker-compose.preview.yml up --build -d --wait
```

This starts only the web server at `https://tank-preview.<domain>` with a separate SQLite volume,
one tournament slot, a one-CPU limit and 1 GiB of RAM. The application publishes no host port.
Open `/console/<PREVIEW_CONSOLE_TOKEN>` privately. Cloud stays offline unless a separate Cloud
Runner with the matching worker credential and its own LiteLLM configuration is started.
To stop Preview, use the same Compose arguments with `down` instead of `up ...` (do not delete volumes).

## Workstation setup

Use Linux or WSL2 with a user systemd session, Node 24+, Docker Engine on `/var/run/docker.sock`
and trusted [AI Sandbox images](../../../ai-sandbox/README.md). As your normal Docker user, from
`projects/tank-arena` of the same revision:

```bash
node deploy/local-runner/install.mjs
install -m 600 deploy/local-runner/.env.example ~/.config/tank-local/runner.env
```

The second command is for first use only. Edit the private file locally:

- Set `TANK_ARENA_URL` to the HTTPS **origin** (no path, trailing slash or Console token).
- Set `EVAL_LOCAL_RUNNER_TOKEN` and `EVAL_LOCAL_RUNNER_ID` to the selected server's Local token and ID only.
  The credential represents this workstation: never install the same pair on another host.
- Leave `EVAL_LOCAL_MODE=fixture` for no-spend smoke tests. Tag the two trusted images locally
  as `ai-sandbox-claude:local-preview` and `ai-sandbox-pi:local-preview`. The fixture only advertises
  `claude / fixture-claude` and `pi / fixture-pi-chat`. It serves synthetic tool calls over loopback
  to the per-run sandbox relay. Docker has no external network. Real CLIs write `strategy.js`;
  the host registers it through the usual fallback. This tests orchestration, not model quality.

To keep separate credentials and workspaces on one workstation, start the foreground client
with `EVAL_LOCAL_PROFILE=production` to select `~/.config/tank-local/production.env` and
`~/.local/share/tank-local/workspaces-production`. An unset profile uses the default
`runner.env` and `workspaces`. For a named profile put the model URL, key file path,
image prefix/tag and trusted client module path in the selected profile file; catalog mode
does not inherit those settings from the shell. Stop one profile before starting another: only one can own
the local approval socket. Approval for another server cannot claim a different queued job.

## Run an experiment

```bash
~/.local/bin/tank-local start
~/.local/bin/tank-local status
```

Select **Local** in the Console, choose the harness/model pairs and create the experiment. It waits
until the workstation user runs the exact command shown on the progress page:

```bash
~/.local/bin/tank-local approve <experiment-id>
```

Only one experiment can run at a time. Approval is delivered over a private Unix socket, not stored.
Starting or reconnecting never claims work. Pause, CPU adjustments, costs, budgets and tournament
results use the same Console as Cloud. To interrupt work or finish testing:

```bash
~/.local/bin/tank-local stop
```

The unit has no automatic startup. A clean stop settles the active work and parks the claim as `paused` at once.
If the server becomes unreachable, the Runner keeps its sandboxes running and carries on when the server
answers again with the same claim. If the workstation disappears, or stays out of touch for 10 minutes
(`EVAL_CLAIM_GRACE_MS` on the server, never counting the server's own restart), the server parks the claim;
the Runner stops its sandboxes when it hears that. Keep `~/.local/share/tank-local/workspaces` (including
receipts and charge journals) private and intact. Only one Runner may use it: a second one refuses to start.
Restart the same Runner, wait for a fresh catalog, resume in the Console, then approve the ID again.
Each sandbox runs with its experiment's memory limit and no swap. A launch waits, with the reason in the
Console, while `MemAvailable` cannot hold the new sandbox at that limit, `EVAL_MEMORY_RESERVE_GB` (default 2)
in `runner.env`, and the headroom the running sandboxes may still take.
WSL2 gets only part of the host's RAM (half by default). To run N sandboxes of M GB, give it at least
N × M GB plus the reserve and room for Docker and the Runner: set `memory=` (and optionally `processors=`)
under `[wsl2]` in `%UserProfile%\.wslconfig`, run `wsl --shutdown` in Windows, then start the Runner again.
The Console shows the Runner's memory check before launch.
A sandbox is also stopped once a filesystem it writes to has less than `EVAL_MIN_FREE_GB` (default 5; 0 turns
it off) GiB free. Under WSL2 the ext4 disk reports the free space of its virtual disk, which can exceed what the
Windows drive behind it still has, so put `EVAL_FREE_SPACE_PATHS=/mnt/c` (comma-separated absolute paths) in the
profile to hold the floor on that drive as well. The Runner refuses to start if it cannot read a listed path.
To update the installed runtime, stop the unit and rerun the installer. It pins the current Node
executable; reinstall after changing Node versions.
[Eval skills](../../README.md#eval-skills) need a runtime from that release and AI Sandbox images that carry
the `ai-sandbox.skills="v1"` label: reinstall, rebuild the images, then restart. The Runner writes a skill seat's
verified files read-only to `.eval-skills/` under its workspaces folder and reports which harnesses can mount
them; until it does, the Console cannot give a Local competitor a skill.

If the workstation also runs a [tournament compute worker](../feng-worker/README.md), as `wsl-devbox`
does, put `WORKER_BACKGROUND=0` in that worker's `~/tank-arena-worker/.env` and restart it. Final-evaluation
stages that run while an experiment's later rounds code then stay on other workers, away from the sandboxes'
CPU; this worker still takes them once the experiment's last round ends.

## Optional real inference

Only if authorized for a **paid** run, stop the unit and set `EVAL_LOCAL_MODE=litellm`,
`LITELLM_BASE_URL`, a separate `LITELLM_API_KEY`, and `EVAL_LOCAL_MODELS` (comma-separated
exact IDs from that endpoint). Use HTTPS or a local loopback LiteLLM instance. Set the image
prefix and tag for your installed releases as needed. As in every mode, the containers have no
external network: they reach the model through a per-run socket and the arena through the game socket
described below. It never adds these models to the Cloud Runner. To revert to the fixture, stop, restore fixture mode and restart.

For a single foreground session using **all eligible coding models** visible to a dedicated
Virtual Key, keep the default configuration in fixture mode and run the following from a
Linux user session with Docker access. Stop any existing Runner first.

```bash
export LITELLM_BASE_URL=https://litellm.example.org
export LITELLM_API_KEY_FILE="$HOME/.config/tank-local/model.key"
export AI_SANDBOX_IMAGE_TAG=local-preview
umask 077
mkdir "$XDG_RUNTIME_DIR/tank-local"
~/.local/bin/tank-local serve --litellm-catalog
rmdir "$XDG_RUNTIME_DIR/tank-local"
```

Use a private file containing just the key (mode 600 on Linux, user-only ACL on Windows).
Only the host reads it, once at startup. The catalog refreshes while the Runner is online;
each sandbox still uses only its assigned model. Catalog visibility does not verify inference
or tool support. Use the same per-experiment approval command; stop with Ctrl+C.

### Mixed local catalog

For an authorized workstation with a native Anthropic Messages client, rebuild the sandbox
base and harness images together. Set `EVAL_LOCAL_MESSAGES_CLIENT` to the absolute path of a
trusted, user-controlled ES module outside this checkout. Use the same foreground command
with `--mixed-catalog` instead of `--litellm-catalog`. The module runs **on the host** and must
never be selected by the server, the experiment or an agent. It exports:

- `listModels()`: return the available, locally approved Claude IDs without prefixes, each as a
  string or as `{ id, max_input_tokens, max_tokens }` (the Anthropic Models API fields). Give the
  limits: without them Copilot falls back to its own catalog, which caps Claude Opus at 128,000.
- `send({ model, body, version, beta, countTokens, runId, sessionId, signal })`: use the approved
  local Messages interface, with `runId` as the interaction ID for that entire sandbox run.
  Return `{ statusCode, headers, body }` with a readable Node stream, preserving the content
  type and retry instructions. Do not return credentials or include prompt data in errors.

The Console lists these IDs with a reserved `local/` prefix. Only Claude Code, Copilot and
Pi use this native route. Each seat is pinned to one model. A missing provider does not switch
to another provider. Charges not reported by the provider remain unknown, not free; the
start threshold cannot bound unreported spend. Set a time limit.

Local containers, like Cloud ones, have no external network. They see a per-run model socket and a
separate game socket for the assigned guide, strategy validation, sparring, submission and replay data.
The host supplies the private environment URL and the attempt's
[seat key](../../README.md#agent-access-seat-keys), and keeps both and the operator credentials outside
the container. Build the AI Sandbox images from this release or later: older entrypoints lack the game socket relay.
