import fs from "node:fs";
import path from "node:path";
import * as sandbox from "../../ai-sandbox/src/index.mjs";

function readKey(file) {
  if (!file || !path.isAbsolute(file) || !fs.lstatSync(file).isFile()) {
    throw new Error("Set LITELLM_API_KEY_FILE to an absolute path to a private key file.");
  }
  return fs.readFileSync(file, "utf8").trim();
}

const localPrefix = "local/";

// Claude IDs from the host Messages client, each a string or an Anthropic Models API entry with its limits.
export function nativeCatalog(list) {
  const catalog = new Map();
  for (const entry of list) {
    const { id, max_input_tokens: input, max_tokens: output } = typeof entry === "string" ? { id: entry } : entry ?? {};
    if (typeof id !== "string" || !/^claude-[a-z0-9.-]{1,51}$/.test(id)) continue;
    const limits = {};
    if (Number.isSafeInteger(input) && input > 0) limits.maxInputTokens = input;
    if (Number.isSafeInteger(output) && output > 0) limits.maxOutputTokens = output;
    catalog.set(id, Object.keys(limits).length ? limits : undefined);
  }
  return catalog;
}

export function createLiteLLMSandbox(config, { catalog = false, messages } = {}) {
  const base = config.LITELLM_BASE_URL;
  if (!base) throw new Error("Set LITELLM_BASE_URL for the Local Runner.");
  const endpoint = new URL(base);
  const loopback = endpoint.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname);
  if ((endpoint.protocol !== "https:" && !loopback) || endpoint.username || endpoint.password ||
      endpoint.search || endpoint.hash) {
    throw new Error("LiteLLM requires an HTTPS or loopback base URL without credentials or query parameters.");
  }
  const key = catalog ? readKey(config.LITELLM_API_KEY_FILE) : config.LITELLM_API_KEY;
  if (!key || /\s/.test(key) || key === config.EVAL_LOCAL_RUNNER_TOKEN) {
    throw new Error("Provide a separate, single-line LiteLLM Virtual Key.");
  }
  const models = (config.EVAL_LOCAL_MODELS || "").split(",").map(m => m.trim()).filter(Boolean);
  if (!catalog && (!models.length || models.includes("*"))) {
    throw new Error("Provide an explicit list of LiteLLM model IDs.");
  }
  const images = { imagePrefix: config.AI_SANDBOX_IMAGE_PREFIX || "", imageTag: config.AI_SANDBOX_IMAGE_TAG || "latest" };
  const options = { litellmBaseUrl: base, litellmApiKey: key };
  let nativeModels = new Map();
  let liteProbeFailed = false;
  let nativeProbeFailed = false;
  const unavailable = () => Object.assign(new Error("Local Messages model or harness unavailable."), {
    code: "LOCAL_MODEL_UNAVAILABLE"
  });
  return {
    SUPPORTED_CLIS: sandbox.SUPPORTED_CLIS,
    probeFailed: id => id.startsWith(localPrefix) ? nativeProbeFailed : liteProbeFailed,
    async listModels() {
      const [primary, native] = await Promise.allSettled([
        sandbox.listModels(options), messages ? messages.listModels() : []
      ]);
      liteProbeFailed = primary.status === "rejected";
      nativeProbeFailed = native.status === "rejected";
      if (liteProbeFailed && !messages) throw primary.reason;
      if (liteProbeFailed) console.error("[tank-local] LiteLLM catalog unavailable.");
      if (nativeProbeFailed) console.error("[tank-local] Local Messages catalog unavailable.");
      const list = primary.status === "fulfilled" ? primary.value : [];
      nativeModels = nativeCatalog(native.status === "fulfilled" ? native.value : []);
      const result = list.filter(({ id, clis }) => clis.length && id.trim() === id && id.length <= 64 &&
        !id.startsWith(localPrefix) && !/[,*\x00-\x1f]/.test(id) && (catalog || models.includes(id)));
      for (const id of nativeModels.keys()) result.push({ id: localPrefix + id, clis: [...sandbox.MESSAGES_CLIS] });
      return result;
    },
    runDoctor: () => sandbox.runDoctor({ ...images, imagesOnly: true }),
    inspectPiCatalog: () => sandbox.inspectPiCatalog(images),
    async runSandbox(opts) {
      let provider = options;
      let model = opts.model;
      // A paused experiment must never change providers if a catalog goes offline.
      if (opts.model.startsWith(localPrefix)) {
        model = opts.model.slice(localPrefix.length);
        if (!messages || !nativeModels.has(model) || !sandbox.MESSAGES_CLIS.includes(opts.cli)) throw unavailable();
        provider = { messagesClient: messages.send, wireApi: "messages", messagesLimits: nativeModels.get(model) };
      }
      // The Runner supplies the isolated network, the seat socket and the localized prompt.
      return sandbox.runSandbox({ ...opts, ...images, ...provider, model, allowedModels: [model] });
    }
  };
}
