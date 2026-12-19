# Private model gateway

A loopback-only Node.js 22+ gateway for the host launcher. It presents one
LiteLLM-compatible endpoint to [AI Sandbox](../../../projects/ai-sandbox/).
It does not establish connections on behalf of a workstation, manage tunnels,
or acquire interactive user credentials. Only configure independently authorized
endpoints approved for the workload and data.

## Configuration

Use a dedicated, unprivileged account. Keep the real environment file, trust
material and all credentials outside the checkout. Never place them in Docker
images, browser settings, command-line arguments or model workspaces.

| Variable | Required value |
| --- | --- |
| `MODEL_GATEWAY_PORT` | Local listening port (default `8080`); the bind address is fixed to IPv4 loopback. |
| `MODEL_GATEWAY_KEY` | Independent random bearer credential, at least 32 printable, non-space characters. |
| `PRIMARY_URL`, `PRIMARY_KEY` | HTTPS base URL (without `/v1`) and dedicated, limited LiteLLM key. Disable cross-model fallbacks on this key. |
| `EXTRA_MODELS` | Optional comma-separated allowlist of exact model IDs. These names are reserved even if the extra endpoint is disabled or unreachable. Use non-sensitive names: the arena displays model IDs. |
| `EXTRA_URL`, `EXTRA_KEY`, `EXTRA_CA_FILE` | All or none. Independently authenticated HTTPS endpoint on `127.0.0.1`, its own random credential (32+ characters) and an absolute path to a dedicated PEM trust anchor. The server certificate must cover that loopback IP. |

An empty extra configuration enables only the primary. An extra endpoint
requires an allowlist. A plain HTTP listener is not a trusted endpoint:
reusing the same port must not grant access to a credential or prompt.
All keys must be different. The gateway never follows redirects.

## Install on the host

From this directory in a reviewed release, using a host with `/usr/bin/node`
at version 22 or later:

```sh
bash ../../scripts/06-install-model-gateway.sh
```

The installer preserves `~/.config/model-gateway/.env` and does not start the unit.
Provision the private file separately, then run `systemctl --user daemon-reload`
and `systemctl --user enable --now model-gateway`. Restart the unit after
changing its configuration. No public listener, DNS entry or ingress rule is needed.

Set **only the host Runner's** `LITELLM_BASE_URL` to the gateway's HTTP
loopback origin and its `LITELLM_API_KEY` to the gateway credential. Do not
change the global LiteLLM settings. The per-run sandbox proxy still enforces
its own token, paths and model allowlist. Verify the visible catalog with
`node bin/ai-sandbox.mjs models` from the AI Sandbox directory.

## Contract and failure modes

- `GET /v1/models` returns approved IDs only. `GET /model/info` projects
  numeric limits and prices only; missing prices are not treated as free.
- Inference is limited to Messages, Messages token counting, Chat Completions
  and Responses. The primary receives its native protocol. The optional
  endpoint must support authenticated `GET /v1/models` and `POST /v1/messages`
  (JSON and SSE), and token counting for clients that use it. Only configure
  an authorized endpoint that accepts one interaction per sandbox launch.
- For optional inference and token counting, the gateway uses the UUIDv4
  `run_id` in the authenticated host proxy's `x-litellm-spend-logs-metadata`
  as `X-InteractionId`. The ID stays constant across requests in that launch.
  A new launch has a new ID, even when resuming a saved workspace. Missing or
  invalid run metadata returns `400 invalid_run_metadata`. Caller-provided
  interaction headers are ignored. No tags or full metadata are sent to the
  optional endpoint. Primary requests and catalog probes are unchanged.
- A `429` from the optional endpoint stays a `429`. The gateway forwards
  a valid `Retry-After` (seconds or IMF-fixdate) and blocks further optional
  inference locally until that deadline, across runs in the same gateway
  process. There is no automatic replay. Provider quotas still apply.
- The optional bridge supports stateless text and function-tool exchanges,
  not remote tools, multimodal input or server-side conversation history.
  Use full history. Requests have a 32 MiB limit and a ten-minute deadline.
  The optional endpoint is limited to one active inference, 60 starts per
  minute and 65,536 output tokens per request. Use concurrency 1 for matrices
  sharing that endpoint. Set a separate hard quota upstream.
- Every optional request checks membership in the live catalog. Active
  streams are also checked every three seconds, with a three-second probe
  deadline. Failed authorization, lost connectivity or removal of a model
  disables the route. No failover, replay or re-routing to the primary.
  Before headers, an outage returns `503 provider_offline`; after headers
  the guarded stream is interrupted, never completed synthetically.
- A disconnected request may already have reached its provider. The
  [arena](../../../projects/tank-arena/) preserves submitted strategies,
  stops dispatch and requires an operator to resume. Reconnection alone
  does not restart the experiment.

Run `node --test gateway.test.mjs` in the checkout for local fixture tests.
