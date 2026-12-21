#!/usr/bin/env node
import process from 'node:process';
import {
  SUPPORTED_CLIS,
  buildImages,
  formatRunTelemetry,
  listModels,
  runDoctor,
  runSandbox,
} from '../src/index.mjs';

function printHelp() {
  console.log(`ai-sandbox — General-purpose Docker AI CLI sandbox connected to LiteLLM

USAGE:
  ai-sandbox run [options] [-- <extra-cli-args>]
  ai-sandbox models [--json] [--all]
  ai-sandbox build [base|claude|codex|copilot|pi|antigravity|grok|all ...]
  ai-sandbox doctor [--json]

RUN OPTIONS (identical across all 4 CLIs):
  --cli <name>              Required. One of: ${SUPPORTED_CLIS.join(', ')}
  --model <id>              Required (or AI_SANDBOX_DEFAULT_MODEL). Primary LiteLLM model ID
  --allowed-models <list>   Comma-separated allowlist (default: only --model; "*" allows all)
  --allow-all               Allow the agent to do everything inside the container (default: false)
  --read-only               Mount workspace read-only and restrict CLI to read-only tools
  --workspace <dir>         Host directory mounted at /workspace (default: current directory)
  --state-dir <dir>         Optional persistent host directory mounted at /home/sandbox (enables --resume)
  -p, --prompt <text>       Run single-shot headless prompt (omit for interactive TTY session)
  --network <mode>          open (default) | llm-only (no internet, LLM proxy only)
  --wire-api <mode>         auto (default) | responses | completions | messages | gemini
  --reasoning-effort <lvl>  Optional reasoning effort (none|minimal|low|medium|high|xhigh|max)
  --harness-profile <id>    Pi experiment: bare-v1 | magic-memory-v1 | magic-astra-v1 (requires -p, --allow-all, --network llm-only)
  --tag <tags>              Comma-separated LiteLLM spend tags (e.g. tank-arena,round-1)
  --memory <limit>          Container memory limit (default: 2g)
  --cpus <limit>            Container CPU limit (default: 2)
  --pids-limit <n>          Container PID limit (default: 512)
  --timeout <sec>           Optional max runtime in seconds
  --summary-out <file>      Write run-summary.json with metrics, tokens, cache & USD cost
  --quiet                   Suppress post-run token/cost summary on stderr
  --image <name>            Override Docker image name
  --image-prefix <prefix>   Image registry prefix (e.g. registry.jingtao.fun)
  --image-tag <tag>         Image tag (default: latest)
  --litellm-url <url>       Override LiteLLM base URL (default: LITELLM_BASE_URL / S_LITELLM_API_URL)
  --keep                    Keep container after exit for debugging

ENVIRONMENT (host-only, NEVER passed into containers):
  S_LITELLM_API_URL / LITELLM_BASE_URL
  S_LITELLM_API_KEY / LITELLM_API_KEY
`);
}

function parseFlags(argv) {
  const flags = {};
  const positionals = [];
  const passthrough = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      passthrough.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '-p' || arg === '--prompt') {
      flags.prompt = argv[++i];
    } else if (arg === '-h' || arg === '--help') {
      flags.help = true;
    } else if (arg === '--allow-all' || arg === '--yolo') {
      flags.allowAll = true;
    } else if (arg === '--no-allow-all') {
      flags.allowAll = false;
    } else if (arg === '--read-only') {
      flags.readOnly = true;
    } else if (arg === '--keep') {
      flags.keepContainer = true;
    } else if (arg === '--quiet' || arg === '-q') {
      flags.quiet = true;
    } else if (arg === '--json') {
      flags.json = true;
    } else if (arg === '--all') {
      flags.all = true;
    } else if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      let key;
      let val;
      if (eq !== -1) {
        key = arg.slice(2, eq);
        val = arg.slice(eq + 1);
      } else {
        key = arg.slice(2);
        val = argv[++i];
      }
      const camel = key.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      if (camel === 'harnessProfile' && (!val || val.startsWith('-'))) throw new Error('Missing --harness-profile value.');
      flags[camel] = val;
    } else {
      positionals.push(arg);
    }
  }

  return { flags, positionals, passthrough };
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);

  if (!command || command === '-h' || command === '--help' || command === 'help') {
    printHelp();
    return;
  }

  const { flags, positionals, passthrough } = parseFlags(rest);
  if (flags.help) {
    printHelp();
    return;
  }

  if (command === 'run') {
    const result = await runSandbox({
      cli: flags.cli,
      harnessProfile: flags.harnessProfile,
      model: flags.model,
      allowedModels: flags.allowedModels,
      allowAll: flags.allowAll,
      readOnly: flags.readOnly,
      workspace: flags.workspace,
      stateDir: flags.stateDir,
      prompt: flags.prompt,
      network: flags.network,
      wireApi: flags.wireApi,
      reasoningEffort: flags.reasoningEffort,
      tags: flags.tag || flags.tags,
      memory: flags.memory,
      cpus: flags.cpus,
      pidsLimit: flags.pidsLimit,
      timeoutSec: flags.timeout,
      summaryOut: flags.summaryOut,
      image: flags.image,
      imagePrefix: flags.imagePrefix,
      imageTag: flags.imageTag,
      litellmBaseUrl: flags.litellmUrl,
      keepContainer: flags.keepContainer,
      quiet: flags.quiet,
      passthroughArgs: passthrough,
    });
    if (!flags.quiet) {
      console.error(`\n${formatRunTelemetry(result)}`);
    }
    process.exitCode = result.exitCode;
    return;
  }

  if (command === 'models') {
    const models = await listModels({ litellmBaseUrl: flags.litellmUrl });
    const filtered = flags.all
      ? models
      : models.filter((m) => m.clis.length > 0);
    if (flags.json) {
      console.log(JSON.stringify(filtered, null, 2));
      return;
    }
    console.log(`Available LiteLLM models (${filtered.length}${flags.all ? ' total' : ' coding-compatible'}):\n`);
    for (const m of filtered) {
      console.log(`  ${m.id.padEnd(42)} [${m.wireApi.padEnd(11)}]  CLIs: ${m.clis.join(', ') || '-'}`);
    }
    return;
  }

  if (command === 'build') {
    buildImages(positionals.length > 0 ? positionals : ['all'], {
      imagePrefix: flags.imagePrefix,
      imageTag: flags.imageTag,
    });
    return;
  }

  if (command === 'doctor') {
    const report = await runDoctor({
      imagePrefix: flags.imagePrefix,
      imageTag: flags.imageTag,
      litellmBaseUrl: flags.litellmUrl,
    });
    if (flags.json) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    console.log(`Docker:  ${report.docker.ok ? `OK (${report.docker.version})` : `FAIL (${report.docker.error})`}`);
    console.log(
      `LiteLLM: ${report.litellm.ok ? `OK (${report.litellm.baseUrl}, ${report.litellm.modelCount} models)` : `FAIL (${report.litellm.error})`}`
    );
    console.log('Images:');
    for (const [name, info] of Object.entries(report.images)) {
      console.log(`  ${name.padEnd(8)} ${info.present ? 'PRESENT' : 'MISSING'}  (${info.image})${info.cliVersion ? ` ${info.cliVersion}` : ''}`);
    }
    if (!report.docker.ok || !report.litellm.ok) {
      process.exitCode = 1;
    }
    return;
  }

  throw new Error(`Unknown command "${command}". Run "ai-sandbox --help" for usage.`);
}

main().catch((err) => {
  console.error(`[ai-sandbox] ERROR: ${err.message}`);
  process.exit(1);
});
