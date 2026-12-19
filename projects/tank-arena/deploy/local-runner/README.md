# Local Eval Runner and isolated Preview

The server manages experiments, validates submissions and schedules matches. One selected Runner
executes **every** AI seat in an experiment. This is not a tournament compute worker. The workstation
connects out over HTTPS. No model address or model credential is configured on the server.

## Preview on the server

Use a separate checkout of the reviewed Preview branch. From `projects/tank-arena`, prepare a private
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
- Set `EVAL_LOCAL_RUNNER_TOKEN` and `EVAL_LOCAL_RUNNER_ID` to the Preview Local token and ID only.
  The credential represents this workstation: never install the same pair on another host.
- Leave `EVAL_LOCAL_MODE=fixture` for no-spend smoke tests. Tag the two trusted images locally
  as `ai-sandbox-claude:local-preview` and `ai-sandbox-pi:local-preview`. The fixture only advertises
  `claude / fixture-claude` and `pi / fixture-pi-chat`. It serves synthetic tool calls over loopback
  to the per-run sandbox relay. Docker has no external network. Real CLIs write `strategy.js`;
  the host registers it through the usual fallback. This tests orchestration, not model quality.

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

The unit has no automatic startup. A clean stop requests a settled pause. The last heartbeat expires
after 30 s. If either machine disappears, the server parks a stale claim after 90 s at the next
recovery check. Keep `~/.local/share/tank-local/workspaces` (including receipts) private and intact.
Restart the same Runner, wait for a fresh catalog, resume in the Console, then approve the ID again.
To update the installed runtime, stop the unit and rerun the installer. It pins the current Node
executable; reinstall after changing Node versions.

## Optional real inference

Only if authorized for a **paid** run, stop the unit and set `EVAL_LOCAL_MODE=litellm`,
`LITELLM_BASE_URL`, a separate `LITELLM_API_KEY`, and `EVAL_LOCAL_MODELS` (comma-separated
exact IDs from that endpoint). Use HTTPS or a local loopback LiteLLM instance. Set the image
prefix and tag for your installed releases as needed. This mode uses the standard networked
AI Sandbox for guide retrieval, sparring and direct submission. It never adds these models
to the Cloud Runner. To revert to the fixture, stop, restore fixture mode and restart.
