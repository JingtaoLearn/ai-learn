# AI Sandbox

General-purpose Docker sandbox environment for running autonomous AI coding CLIs (**Claude Code**, **OpenAI Codex**, **GitHub Copilot**, **Pi**, **Google Antigravity**, and **xAI Grok Build**) against a **LiteLLM** gateway with zero-key-in-container secret isolation, strict model allowlisting, and a single uniform interface.

Built to be general-purpose for any autonomous coding workflow, with first-class support for AI competition platforms such as [Tank Arena](../tank-arena/).

## Key Features

- **Separate Docker image per CLI, shared base layer**:
  - `ai-sandbox-base` — Node 22, Python 3, git, curl, jq, ripgrep, non-root `sandbox` user, unified entrypoint
  - `ai-sandbox-claude` — `@anthropic-ai/claude-code`
  - `ai-sandbox-codex` — `@openai/codex`
  - `ai-sandbox-copilot` — `@github/copilot` (runs in `COPILOT_OFFLINE=true` BYOK mode — no GitHub login required)
  - `ai-sandbox-pi` — `@earendil-works/pi-coding-agent`
  - `ai-sandbox-antigravity` — Google Antigravity CLI (`agy` native Go binary, API-key mode via `GOOGLE_GEMINI_BASE_URL` + host Gemini-to-LiteLLM bridge)
  - `ai-sandbox-grok` — xAI Grok Build CLI (`grok` native binary, generated `~/.grok/config.toml` pointing at the host proxy)
- **Uniform parameters across all CLIs**: `--cli`, `--model`, `--allowed-models`, `--reasoning-effort`, `--allow-all`, `--read-only`, `--workspace`, `--state-dir`, `--prompt`, `--network`, `--timeout`, `--summary-out`, `--quiet`.
- **Full Streaming & Non-Streaming Telemetry**:
  - Automatically queries LiteLLM `/model/info` on proxy startup and taps SSE/JSON responses across `/v1/responses`, `/v1/chat/completions` (auto-injecting `stream_options.include_usage: true`), and `/v1/messages`.
  - Records exact `modelsUsed`, `effortsObserved` (requested & response-confirmed), `inputTokens`, `uncachedInputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `cacheHitRate`, `outputTokens`, `reasoningTokens`, per-request trace, and exact USD cost (`cost.totalUsd`) in `summary.json`, `runSandbox()` return value, and the post-run stderr banner.
  - `reasoningTokens` is `null` (and `reasoningUnreportedRequests` counts the responses) when a response's usage has no reasoning count. LiteLLM's Anthropic format, which Claude Code receives, has none: the reasoning is part of `outputTokens`.
  - Without a LiteLLM cost header, cost is priced from `/model/info`, including long-context tiers (`input_cost_per_token_above_200k_tokens` and the matching output/cache rates) once the full prompt exceeds the threshold.
  - A request that ended without billable usage carries `terminalEvent` (the last stream event) in the trace, and refused requests are listed in `proxy.blocked` with their reason, path and requested model (never a credential).
- **Zero-key-in-container secret security**:
  - Real `LITELLM_API_KEY` / `S_LITELLM_API_KEY` stays strictly in the host launcher process and **never enters the container** (absent from container `env`, mounted files, and `docker inspect`).
  - Each run starts an ephemeral host-side credential-injecting reverse proxy authenticated with a 256-bit per-session random token (`sbx_<hex>`).
  - The proxy enforces a strict **path allowlist** (only inference endpoints + `/v1/models`; blocks LiteLLM admin/key/spend endpoints with `403`) and a strict **model allowlist** (filters `GET /v1/models` and rejects disallowed models in `POST` payloads with `403`).
  - So the allowlist cannot be bypassed through LiteLLM itself, inference requests reach the upstream without a query string (except Anthropic `?beta=…`), and a body carrying a LiteLLM routing or control field (`fallbacks`, `context_window_fallbacks`, `content_policy_fallbacks`, `user_config`, `model_list`, `api_base`, `base_url`, `api_key`, `api_version`, `custom_llm_provider`, `num_retries`, `mock_*`, `litellm_*`) is rejected with `400`.
  - The session token and the prompt reach the container as name-only `docker run -e NAME` flags with the values in the docker process environment, so they do not appear in the host process list.
- **Per-session request limits**: each session may have at most 32 inference requests in flight and 64 MB of request bodies buffered at once; beyond that the proxy answers `429` (CLIs retry). A single body over 32 MB gets `413`. A malformed request gets `400` and never affects other sessions sharing the host process.
- **Permission toggle (`--allow-all`)**:
  - `--allow-all` enables full autonomous execution inside the container (ideal for AI Arena strategy loops).
  - Omitting `--allow-all` keeps each CLI in workspace-restricted / confirmation mode; `--read-only` additionally mounts `/workspace` read-only (`:ro`).
- **Container hardening**: non-root UID/GID matching host user, `--cap-drop=ALL`, `--security-opt=no-new-privileges`, CPU/memory/PID limits, a read-only image with ephemeral RAM-backed `/home/sandbox`, `/tmp` and `/var/tmp` tmpfs mounts, and optional `--network llm-only` (`--network none` + Unix domain socket relay). The memory limit has no swap (`--memory-swap` equals `--memory`), and `--oom-score-adj 500` makes the kernel kill a sandbox before the host processes that manage it.
  - The image's own filesystem is read-only (`--read-only`), so nothing lands in the container's writable layer, which no disk check would see. The CLIs write only to the home, `/tmp` and `/var/tmp` (tmpfs, 512 MB each besides the home) and the bind mounts.
  - Every tmpfs mount is `nosuid,nodev`. The home and temporary directories remain executable for helper binaries and scripts. Pi experiment profiles mask `/workspace/.cortexkit` with an empty read-only `noexec` mount to exclude project policy. Docker cannot mount a bind `nosuid` or `nodev`; for `/workspace` and the other binds, `no-new-privileges` disarms setuid files and Docker's device cgroup blocks device nodes.
  - The `llm-only` proxy socket is `0600` in a private `0700` directory: the container runs as the launching user's UID, so only the owner has to connect.
- **Bounds for unattended runs** (programmatic API):
  - With `captureOutput`, the result keeps the first and last 256 K characters of each stream, with an `[ai-sandbox: N characters omitted]` line in between, so an output flood cannot exhaust the host process. Each stream is decoded as UTF-8 across chunk boundaries, and neither cut splits a character. `onOutput` still receives every chunk; an observer that throws is reported once.
  - `maxFileSize` (bytes) sets `--ulimit fsize`, the largest file any process in the container may write, bind mounts and tmpfs included. Off by default.
  - `diskLimit: { bytes, entries, intervalMs = 5000, minFreeBytes = 0, freeSpacePaths = [] }` checks the host directories the agent can write (`/workspace` unless read-only, the session history and a `--state-dir`) about every `intervalMs`: the next check starts that long after one ends, and checks go on while a graceful stop runs. Each check reads at most `entries` + 1 entries, never follows a link and treats names as bytes, so one that is not valid UTF-8 still counts; a check cut short by its 5 s budget is judged on what it counted. Over `bytes` (allocated) or `entries`, or with a folder the host cannot read, the container is killed at once, even mid-stop. With `minFreeBytes`, a check first reads the free space (`statfs`) of the filesystems holding those directories and of `freeSpacePaths` (absolute paths, read once at launch), and kills the container when one has less: a backstop for writes no walk sees, such as a deleted file still held open. A tmpfs is exempt, since its pages count against the container's memory limit. The result and `summary.json` then carry `diskLimitExceeded: { reason, ... }`; such a stop is neither `timedOut` nor `interrupted`. Off by default. What a writer adds between two checks can exceed the limit.
  - `shouldLaunch({ network, dockerNetwork, skills })` is called with the network the container is about to get and the names of its [mounted skills](#mounted-skills), so a caller can refuse anything but `llm-only`.
- **Programmatic Node.js ESM API**: zero runtime dependencies (`node >= 22`), importable directly by Tank Arena or other orchestrators.

## Architecture

```text
Host (trusted boundary)                           Docker Container (untrusted sandbox)
┌──────────────────────────────────────────┐      ┌────────────────────────────────────────┐
│ ai-sandbox launcher (Node 22, zero deps) │      │ ai-sandbox-{claude|codex|copilot|pi}   │
│                                          │      │  - Non-root user, cap-drop=ALL         │
│  [Ephemeral Credential-Injecting Proxy]  │◄────►│  - Sees ONLY LLM_SESSION_TOKEN (sbx_*) │
│   • Verifies 256-bit session token       │ HTTP │  - Uniform SANDBOX_* env contract      │
│   • Enforces path & model allowlists     │  or  │  - Ephemeral tmpfs /home/sandbox       │
│   • Injects real LITELLM_API_KEY + tags  │ Unix │  - Bind-mounted /workspace (:rw | :ro) │
└───────────────────┬──────────────────────┘ sock └────────────────────────────────────────┘
                    │ HTTPS + real Bearer key
                    ▼
        LiteLLM Gateway (e.g. https://litellm.jingtao.fun)
```

## Quick Start

### 1. Host Environment

Copy `.env.example` or export the host variables (never commit real keys):

```bash
export S_LITELLM_API_URL=https://litellm.jingtao.fun
export S_LITELLM_API_KEY=<your-litellm-virtual-key>
```

### 2. Build Images

Use one current set of images. `latest` is the distribution tag, not a package version.
The CLI Dockerfiles pin the installed versions and check the binaries at build time:
Claude Code 2.1.353, Codex 0.179.0, Copilot 1.0.129, Pi 1.10.0 (Magic Context 0.49.153),
Antigravity 1.6.1 and Grok 1.0.116. Update the corresponding Dockerfile and any
archive checksums or Pi npm lock together when upgrading. `doctor` reports the installed
CLI versions; each run uses the inspected image ID and records `cliVersion` in its summary.
The base records the installed Debian package versions in `/usr/local/share/ai-sandbox-packages.tsv`.

Build all 5 images (base + 4 CLIs) or any individual CLI image:

```bash
cd projects/ai-sandbox
./scripts/build-images.sh all
# Or build a single CLI image:
./scripts/build-images.sh codex
```

Verify readiness:

```bash
node ./bin/ai-sandbox.mjs doctor
node ./bin/ai-sandbox.mjs models
```

### 3. Run Any CLI with Identical Parameters

Headless single-shot run with full container permissions (`--allow-all`):

```bash
node ./bin/ai-sandbox.mjs run \
  --cli claude \
  --model gpt-6.1-sol \
  --allowed-models gpt-6.1-sol,gemini-4-neon \
  --allow-all \
  --workspace ./work \
  --tag tank-arena \
  --summary-out ./run-summary.json \
  -p "Read https://tank.ai.jingtao.fun/llms.txt and build a strategy."
```

Switch `--cli` to `codex`, `copilot`, `pi`, `antigravity` or `grok` with the **exact same flags**. Omit `-p` for an interactive TTY session.

### 4. Network & State Modes

- `--network open` *(default)*: Container has normal outbound network access (e.g., fetching docs, installing packages) plus access to the host LLM proxy bound strictly to the Docker bridge gateway IP.
- `--network llm-only`: Container runs with `--network none` (zero internet or LAN access) and reaches the host LLM proxy exclusively through an ephemeral Unix domain socket relay. Tank Arena Auto Eval runs every harness (Claude Code, Codex, Copilot, Pi, Antigravity, Grok) this way. Programmatic callers may add `seatSocketPath`, a host Unix socket relayed to `127.0.0.1:4142` inside the container; it requires `llm-only`.
- In every mode the proxy forwards only tools the CLI runs itself: Anthropic custom tools and OpenAI `function`/`custom` tools, including Codex's namespaces of them. Provider-run tools (Anthropic web search, web fetch and code execution, OpenAI hosted search, file search, code interpreter, computer use and MCP tools, Gemini search, URL context and code execution), `mcp_servers` and `web_search_options` are removed from the request and listed in `summary.proxy.blocked` with reason `tool`, so a model cannot reach the internet on the agent's behalf.
- `--state-dir <dir>` *(optional)*: Bind-mounts a persistent host directory at `/home/sandbox` instead of ephemeral tmpfs so CLI sessions can `--resume` across timeouts or multi-turn workflows (real LiteLLM keys still never enter the container).

## Permission Mapping Across CLIs

| Flag | Claude Code | Codex CLI | GitHub Copilot CLI | Pi CLI | Grok Build CLI |
|---|---|---|---|---|---|
| Default (`--allow-all=false`) | `--permission-mode default` | `--sandbox workspace-write` | Workspace-scoped | `--tools read,edit,write,grep,find,ls` (no `bash`) | `--permission-mode acceptEdits` |
| `--allow-all` | `--dangerously-skip-permissions` | `--dangerously-bypass-approvals-and-sandbox` | `--allow-all` | `--tools read,bash,edit,write,grep,find,ls` | `--always-approve` |
| `--read-only` (`:ro` mount) | `--permission-mode plan --allowedTools Read,Glob,Grep` | `--sandbox read-only` | `--deny-tool write --deny-tool shell` | `--tools read,grep,find,ls` | `--permission-mode plan` |

## Programmatic Usage (e.g., Tank Arena Orchestrator)

```js
import { runSandbox } from '../ai-sandbox/src/index.mjs';

const result = await runSandbox({
  cli: 'codex', // 'claude' | 'codex' | 'copilot' | 'pi' | 'antigravity' | 'grok'
  model: 'gpt-6.1-sol',
  allowedModels: ['gpt-6.1-sol'],
  allowAll: true,
  workspace: '/path/to/strategy-workspace',
  tags: ['tank-arena', 'round-1'],
  timeoutSec: 600,
  prompt: 'Develop and validate a Tank Arena strategy following /llms.txt.',
  // Optional bounds for unattended runs (see Key Features).
  maxFileSize: 2 ** 30,
  diskLimit: { bytes: 2 ** 31, entries: 50_000, minFreeBytes: 5 * 2 ** 30 },
});

console.log(result.exitCode, result.durationMs, result.proxy);
```

## Pi experiment profiles

One Pi image serves multiple competitors. It installs Pi 1.10.0 and
[`@cortexkit/pi-magic-context`](https://github.com/cortexkit/magic-context/tree/v0.49.153/packages/pi-plugin)
0.49.153 from the checked-in npm lock. No packages are fetched at session startup.
Omit `harnessProfile` for the existing Pi defaults, **not** an explicitly bare control.

| `harnessProfile` | Extension tools in addition to `read,bash,edit,write,grep,find,ls` | Compaction |
| --- | --- | --- |
| `bare-v1` | None; disable automatic extensions, discovered skills, MCP, templates and context files | Native Pi |
| `magic-memory-v1` | `ctx_search`, `ctx_memory`, `ctx_note`, `ctx_expand` | Native Pi; Historian off |
| `magic-astra-v1` | The four above and `ctx_reduce` | Magic Context; Historian uses `litellm/gpt-6.3-astra` at `max`, without fallbacks |

`magic-astra-v1` requires `gpt-6.3-astra` as the primary model. Dreamer, embedding downloads and the optional
todo tool are off. A helper call shares the seat's model proxy, budget and resource limits. The image controls
extension paths and arguments; workspace configuration cannot select a different plugin. Explicit profiles
require a headless prompt, `--allow-all`, `--network llm-only`, one allowed model, no persistent home and
no extra CLI arguments. They use file-backed Pi sessions even when the session directory is temporary.
Every explicit profile still passes `--no-skills`, so Pi discovers no skills of its own. A
[mounted skill](#mounted-skills) is added explicitly with `--skill` after the profile's arguments and loads
despite `--no-skills`; the summary records it in `skills`, separately from `harnessProfile`.
Magic Context data lives in the disposable home, **not** in the mounted transcript directory. Retrying
can resume a retained Pi conversation but starts a fresh plugin database.

```bash
# Offline fixture: real Docker and plugins, synthetic model responses, no key needed
node scripts/verify-pi-profiles.mjs
# Drive a long synthetic file-reading session. Require a metered Historian summary in the parent.
node scripts/verify-pi-profiles.mjs --history
```

For a real run use `--cli pi --harness-profile magic-astra-v1 --model gpt-6.3-astra --reasoning-effort max`
with the required run options above. `runDoctor({ imagesOnly: true })` reports `piCatalog` only for an
image with a recognized profile contract. Pass its `imageId` as `profileImageId` to `runSandbox()` to pin
the selection. The host runs the inspected image ID and checks the first model request's declared tools
before forwarding. `profileTools` records those names, not a claim that the agent used them or that
the Historian completed a summary.

## Mounted skills

`runSandbox({ skills: [{ name, dir }] })` gives the agent extra Agent Skills without changing its task prompt;
the CLIs add the skills' descriptions to their system prompt themselves. Each `name` matches
`^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$` and is unique, with at most 16 skills. Each `dir` is an absolute host
path to a real directory, not a link, holding a regular `SKILL.md` file. The tree under it holds only regular
files and directories (no links anywhere), at most 512 entries and 8 levels deep. A skill must not overlap the
workspace, the state directory or the session history, and must not contain the host's temp directory (scratch
session history and proxy sockets are created there) or the folder of `transcriptOut` or `summaryOut`.

Docker mounts each directory read-only at `/run/ai-sandbox/skills/<name>`, outside `/home/sandbox` and
`/workspace`, and the container's root file system is read-only, so the agent cannot change a mounted skill or
add one next to it. The adapter gets `SANDBOX_SKILLS_DIR=/run/ai-sandbox/skills` and `SANDBOX_SKILLS=<name>,<name>`
only when skills are mounted, so a run without skills keeps its environment. It checks every name again and
registers the skills the way its CLI discovers them:

| CLI | Registration |
| --- | --- |
| Claude Code | Links `~/.claude/skills/<name>` to the mount and sets `SLASH_COMMAND_TOOL_CHAR_BUDGET=40000` unless it is already set: Claude Code's skill listing budget is 1% of the context window, and below it Claude Code drops the mounted skills' descriptions. |
| Copilot | Sets `COPILOT_SKILLS_DIRS=/run/ai-sandbox/skills`. The adapter's `COPILOT_HOME` keeps Copilot from reading `~/.agents/skills`. |
| Codex | Links `~/.agents/skills/<name>` to the mount, since Codex has no setting for another skill root, and sets `[features] omit_skill_descriptions = false` so Codex lists descriptions like the other CLIs. |
| Pi | Adds `--skill /run/ai-sandbox/skills/<name>` per skill, with or without an [experiment profile](#pi-experiment-profiles). |
| Antigravity | Links `~/.gemini/antigravity-cli/skills/<name>` to the mount. |
| Grok | Adds `[skills] paths = ["/run/ai-sandbox/skills"]` to the generated `~/.grok/config.toml`. |

The skill roots in the home (`~/.claude/skills`, `~/.agents/skills` and `$CODEX_HOME/skills` for Codex,
`~/.gemini/antigravity-cli/skills` for Antigravity) stay writable, so an agent can add skills of its own there;
only the mounted skills are read-only. Registration is repeatable on a persistent home: links are replaced, and
the adapter stops if the agent left anything other than a link under a skill's name. Images that register skills
carry the label `ai-sandbox.skills="v1"`. `runDoctor({ imagesOnly: true })` reports it per image as
`skills: "v1" | null`, and `runSandbox()` refuses skills on an image without it (error code
`SANDBOX_SKILLS_UNSUPPORTED`).

The summary lists the mounted `skills` by name. To show which files the agent read, put a marker in a skill
file's body, not in its frontmatter: `<!-- ai-sandbox-skill-read: <name>/<relative path> -->`. Place it directly
after the frontmatter or the title, so a read tool that truncates long output still returns it. Before the run,
the host collects the markers that the skill's text files (up to 1 MiB each) hold for that skill's name. When the
run has skills, the proxy searches the strings of every inference request for
`/<!-- ai-sandbox-skill-read: ([a-z0-9-]+\/[A-Za-z0-9._\/-]+) -->/g`, also with `<` and `>` written as the JSON
escapes `\u003c` and `\u003e` (a tool result that is itself JSON), and records the first request carrying each
collected marker. A marker no skill file holds is ignored, so an agent that prints markers cannot fake reads.
Token counts and refused requests do not count, and a request the scan cannot read is forwarded unchanged. The
result is `skillReads: [{ marker, request, at }]` in order of first sighting, with the 1-based inference request
number and the time; it is `[]` when no marker was seen and absent for a run without skills. A marker in a
request means the file's text reached the model, usually through a tool result, not that the agent followed it.

```bash
# Offline fixture: real images, synthetic model responses, no key needed. Optionally name CLIs.
node scripts/verify-skills.mjs
node scripts/verify-skills.mjs claude pi
# Also print each request's prompt/token/size and save the request bodies to <tmp>/verify-skills-<cli>.json.
VERIFY_SKILLS_DEBUG=1 node scripts/verify-skills.mjs codex
```

The fixture mounts a skill whose description holds a random token and checks for each CLI that the first
request with the prompt shows the token. It also checks that the mount rejects writes and, for Pi, that reading
the file records its marker.

Verified against the real images on 2026-12-22: all six CLIs list the mounted skill's description in the first
request with the prompt, the mount rejects writes, Pi records the read marker after a turn that reads the skill
file, and Pi's `bare-v1` profile loads `--skill` despite its `--no-skills`. Read telemetry is verified end to
end for Pi only; for the other CLIs it rests on the proxy tests.

## LiteLLM Protocol Compatibility Notes

- **Claude Code** speaks Anthropic `/v1/messages` (all auxiliary haiku/sonnet/opus env vars are mapped to `--model` so background calls stay within `--allowed-models`).
- **Codex CLI** speaks OpenAI `/v1/responses` (`web_search = "disabled"` is set in generated `config.toml` so non-OpenAI LiteLLM models also work cleanly).
- **Copilot CLI** and **Pi CLI** auto-select `responses` vs `completions` (`*-chat` models default to `completions`; override with `--wire-api completions|responses`).
- **Pi CLI** gets each model's `contextWindow` / `maxTokens` from LiteLLM `/model/info` (`max_input_tokens` / `max_output_tokens`). A limit LiteLLM does not advertise falls back to 1,000,000 / 65,536 (output capped at the context), is logged to stderr, and is listed in `summary.modelLimits[<model>].fallback`.
- **Grok Build CLI (`grok`)** speaks OpenAI `/v1/responses` (or `/v1/chat/completions` for `*-chat` models), with the model's context window and output limit from LiteLLM. It may send auxiliary calls at a lower effort or for other models; refused ones are listed in `summary.proxy.blocked`.
- **Antigravity CLI (`agy`)** speaks Google's native `/v1beta/models/<model>:streamGenerateContent` API; the host proxy transparently bridges it to LiteLLM's `/v1/chat/completions` (fixing Antigravity's `role:"model"` `functionResponse` turns and restoring full streaming token/cache/USD telemetry). An upstream error, a broken-off stream or unparsable tool-call arguments end the stream with a Gemini `{"error": …}` chunk instead of a `STOP` completion.

### Model limits and reasoning effort per harness

The launcher reads each model's context window (`max_input_tokens`) and output limit (`max_output_tokens`)
from LiteLLM `/model/info` and passes them as `SANDBOX_MODEL_LIMITS`; a native Messages run takes them from
`messagesLimits` (`{ maxInputTokens, maxOutputTokens }`) instead. A harness gets only advertised values;
without one it keeps its own default, except Pi and Grok, which use 1,000,000 / 65,536 and log it.

| Harness | Context window | Output limit | `--reasoning-effort max` |
|---|---|---|---|
| Claude Code | `CLAUDE_CODE_MAX_CONTEXT_TOKENS`, which also stops the "doesn't recognize the model" warning | `CLAUDE_CODE_MAX_OUTPUT_TOKENS` (otherwise 32,000 for a gateway ID) | `--effort max`, sent as `output_config.effort`; `CLAUDE_CODE_ALWAYS_ENABLE_EFFORT=1` |
| Codex | `model_context_window`; `model_auto_compact_token_limit` at 90%, Codex's own ceiling. Codex 0.179 caps the window at 872,000 | not sent | `model_reasoning_effort` |
| Copilot | `COPILOT_PROVIDER_MAX_PROMPT_TOKENS`; a model in Copilot's own catalog keeps a lower catalog limit (922,000 for gpt-6.1-terra) | `COPILOT_PROVIDER_MAX_OUTPUT_TOKENS` | `--reasoning-effort` |
| Pi | `contextWindow` in `models.json` | `maxTokens` | `--thinking` |
| Grok | `context_window` in `config.toml` | `max_completion_tokens` | `--reasoning-effort`; Grok ignores an effort for `*-chat` models |
| Antigravity | its built-in Gemini catalog; no setting | built-in catalog | the highest level `agy models` lists for the model (xhigh for gemini-4-neon) |

Claude Code still prints `[claude-code:unrecognized_model]` for a gateway ID. Silencing it would map the
ID to a Claude model with `modelOverrides` and give it that model's behaviour.

LiteLLM passes the effort upstream in every dialect for models its upstream serves through the Responses API,
such as `gpt-6.3-astra`: Anthropic `output_config.effort`, Responses `reasoning.effort`, Chat `reasoning_effort`
(the proxy adds `allowed_openai_params`) and the Gemini bridge. For a chat-only route such as `gemini-4-neon`,
LiteLLM's Messages and Responses adapters drop the effort, even with `reasoning_effort` and
`allowed_openai_params` in the body; only Chat Completions (Copilot, and Antigravity through the bridge)
reaches that model with it.

The [Local Eval Runner](../tank-arena/deploy/local-runner/#mixed-local-catalog) may instead
pass a trusted host-only `messagesClient` to `runSandbox()` for one explicit model.
Claude Code, Copilot and Pi then use native Anthropic Messages over a per-run Unix socket.
This path does not consult LiteLLM, use its key or translate to OpenAI protocols. Pi uses
adaptive thinking for these models. Token telemetry is captured independently of pricing.

## Runner session retention

The host may opt into `historyDir` for any harness. The Runner uses it for Claude Code, Codex,
Copilot and Pi and isolates history by experiment, round, competitor, harness and model.
Only that directory is mounted; the generated configuration and home stay ephemeral.
On a retry `resumeHistory` requests native continuation for those four when a nonempty JSONL
transcript exists. Otherwise the CLI starts with the retained workspace. Grok and Antigravity
keep their sessions there only for the transcript and always use workspace recovery.
Rebuild the base and CLI images together.

Treat transcripts as private: they can contain prompts, tool output, and private
experiment links. Use a restricted directory on persistent storage, never a
shared user home. Remove retained histories after the experiments are finished.
Continuation does not restore an in-flight inference, guarantee support in older
CLI versions, or undo any tool actions that already ran.

### Session transcripts

With `transcriptOut`, `runSandbox()` copies the CLI's own session record to that host file after the run,
including a timed-out or interrupted one. Without `historyDir` it mounts a private directory for this run
only and removes it afterwards; with a retained history it copies only the files this run changed.

| Harness | Files copied from the session directory |
|---|---|
| Claude Code | `<project>/<session>.jsonl`, subagent sessions included |
| Codex | `YYYY/MM/DD/rollout-*.jsonl` |
| Copilot | `<session>/events.jsonl` |
| Pi | `<session>.jsonl` |
| Grok | `<cwd>/<session>/chat_history.jsonl` |
| Antigravity | `<conversation>/.system_generated/logs/transcript_full.jsonl` |

Each copied file follows a `{"transcriptFile": "<path>", "bytes": N}` line. Above `transcriptMaxBytes`
(default 20 MB) the start and the end are kept in whole lines and a
`{"transcriptTruncated": true, "omittedBytes": N}` line stands for the middle. The session token, the
gateway key and known credential formats (`sbx_…`, `sk-…`, seat keys, GitHub, Google and AWS keys, PEM private
keys) become `[REDACTED]`. Links in the session directory are never followed. The result's `transcript`
gives the path, file count, size and truncation; a transcript that cannot be saved never fails the run.

## Testing

```bash
# Unit tests (proxy security, model allowlist, SSE/JSON telemetry, pricing & Docker hardening)
npm test

# Live Docker E2E verification (secret isolation, llm-only socket relay, read-only)
node ./scripts/verify-e2e.mjs

# Mounted skills per CLI, offline (synthetic model responses)
node ./scripts/verify-skills.mjs

# Comprehensive 12-combination live matrix (4 CLIs x multiple models x efforts x permissions x network x state-dir + token/cache/cost checks)
node ./scripts/verify-matrix.mjs
```
