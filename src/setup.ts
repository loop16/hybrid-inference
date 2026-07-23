import { createInterface, type Interface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import type { AuthEvent, AuthPrompt, Model } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
  INTERRUPTION_MODES,
  THINKING_LEVELS,
  configPath,
  readSavedConfig,
  type SavedConfig,
  type ThinkingLevel,
  writeSavedConfig,
} from "./config.js";
import { ensureOllama, findOllamaBinary, getOllamaVersion, isOllamaRunning, type OllamaModelInfo } from "./ollama.js";

function formatBytes(bytes: number): string {
  return bytes === 0 ? "unknown size" : `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GiB`;
}

async function choose<T>(readline: Interface, label: string, values: readonly T[], describe: (value: T) => string): Promise<T> {
  if (values.length === 0) throw new Error(`No choices are available for ${label}.`);
  stdout.write(`\n${label}:\n`);
  values.forEach((value, index) => stdout.write(`  ${index + 1}. ${describe(value)}\n`));
  while (true) {
    const answer = (await readline.question("Select a number: ")).trim();
    const index = Number.parseInt(answer, 10) - 1;
    const selected = values[index];
    if (selected !== undefined && String(index + 1) === answer) return selected;
    stdout.write(`Enter a number from 1 to ${values.length}.\n`);
  }
}

async function chooseThinking(readline: Interface, label: string): Promise<ThinkingLevel> {
  return await choose(readline, label, THINKING_LEVELS, (value) => value);
}

async function chooseInteger(
  readline: Interface,
  label: string,
  suggestion: number,
  options: { minimum?: number; maximum?: number } = {},
): Promise<number> {
  while (true) {
    const answer = (await readline.question(`${label} [suggested ${suggestion}]: `)).trim();
    const value = answer === "" ? suggestion : Number.parseInt(answer, 10);
    if (Number.isSafeInteger(value) && value >= (options.minimum ?? 1) && value <= (options.maximum ?? Number.MAX_SAFE_INTEGER)) {
      return value;
    }
    stdout.write(`Enter an integer from ${options.minimum ?? 1} to ${options.maximum ?? Number.MAX_SAFE_INTEGER}.\n`);
  }
}

async function yesNo(readline: Interface, label: string, suggested: boolean): Promise<boolean> {
  const suffix = suggested ? "Y/n" : "y/N";
  while (true) {
    const answer = (await readline.question(`${label} [${suffix}]: `)).trim().toLowerCase();
    if (answer === "") return suggested;
    if (answer === "y" || answer === "yes") return true;
    if (answer === "n" || answer === "no") return false;
  }
}

async function authPrompt(readline: Interface, prompt: AuthPrompt): Promise<string> {
  if (prompt.type === "select") {
    const selected = await choose(readline, prompt.message, prompt.options, (option) =>
      option.description ? `${option.label} — ${option.description}` : option.label,
    );
    return selected.id;
  }
  return await readline.question(`${prompt.message}${prompt.placeholder ? ` (${prompt.placeholder})` : ""}: `);
}

function authNotification(event: AuthEvent): void {
  if (event.type === "auth_url") {
    stdout.write(`\nOpen this URL to authenticate:\n${event.url}\n${event.instructions ? `${event.instructions}\n` : ""}`);
  } else if (event.type === "device_code") {
    stdout.write(`\nOpen ${event.verificationUri} and enter code ${event.userCode}.\n`);
  } else if (event.type === "info") {
    stdout.write(`${event.message}\n`);
    for (const link of event.links ?? []) stdout.write(`${link.label ?? "Link"}: ${link.url}\n`);
  } else {
    stdout.write(`${event.message}\n`);
  }
}

function describeFrontier(model: Model<any>): string {
  return `${model.provider}/${model.id}${model.name && model.name !== model.id ? ` — ${model.name}` : ""} (context ${model.contextWindow.toLocaleString()})`;
}

function describeLocal(model: OllamaModelInfo): string {
  const capabilities = model.capabilities.length > 0 ? model.capabilities.join(", ") : "capabilities not reported";
  const context = model.nativeContextWindow > 0 ? model.nativeContextWindow.toLocaleString() : "not reported";
  return `${model.name} — ${formatBytes(model.size)}, native context ${context}, ${capabilities}`;
}

export async function runSetup(cwd = process.cwd(), options: { portable?: boolean } = {}): Promise<SavedConfig> {
  if (!stdin.isTTY || !stdout.isTTY) throw new Error("Setup needs an interactive terminal.");
  const readline = createInterface({ input: stdin, output: stdout });
  const existing = await readSavedConfig(cwd);
  const host = existing?.local.ollamaHost ?? "http://127.0.0.1:11434";
  const ollama = await ensureOllama(cwd, host);
  try {
    stdout.write(`Ollama: ${ollama.binary} (version ${ollama.version})${ollama.startedByHarness ? " (started for this command)" : " (already running)"}\n`);
    const localModels = await ollama.listModels();
    if (localModels.length === 0) {
      throw new Error(`Ollama has no installed models. Pull a tool-capable model with \`${ollama.binary} pull <model>\`, then rerun setup.`);
    }

    const runtime = await ModelRuntime.create();
    const frontierModels = runtime.getModels("openai-codex");
    if (frontierModels.length === 0) throw new Error("Pi's openai-codex provider did not report any models.");

    stdout.write("\nNo local model is selected automatically. The following choices are written to project-local .hybrid/config.json.\n");
    const frontier = options.portable ? undefined : await choose(readline, "Frontier model (ChatGPT OAuth)", frontierModels, describeFrontier);
    const frontierThinking = frontier === undefined ? existing?.frontier.thinking ?? "off" : frontier.reasoning ? await chooseThinking(readline, "Frontier reasoning level") : "off";
    const local = await choose(readline, "Installed Ollama model", localModels, describeLocal);
    const localThinking = local.capabilities.includes("thinking") ? await chooseThinking(readline, "Local reasoning level") : "off";

    stdout.write("\nSidecar interruption policy:\n");
    const interruptionMode = options.portable
      ? "tool-boundary" as const
      : await choose(readline, "Interruption mode", INTERRUPTION_MODES, (mode) => mode === "tool-boundary"
        ? "tool-boundary — judge reasoning concurrently and intercept before computer access (recommended for speed)"
        : "abort-resume — abort frontier generation and resume with local evidence (experimental; spends more frontier tokens)");
    if (options.portable) stdout.write("Portable hosts use tool-boundary interception.\n");
    const decisionTimeoutMilliseconds = await chooseInteger(readline, "Maximum milliseconds for a sidecar routing decision", 3_000, { minimum: 250, maximum: 30_000 });
    const minimumReasoningCharacters = await chooseInteger(readline, "Reasoning-summary characters before starting the sidecar", 1, { minimum: 1, maximum: 8_000 });

    stdout.write("\nLocal context policy (each value is explicit and persisted):\n");
    const nativeContextWindow = local.nativeContextWindow > 0
      ? local.nativeContextWindow
      : await chooseInteger(readline, "The model did not report a native context limit; enter it", 32_768);
    const contextWindow = await chooseInteger(readline, "Context window", Math.min(8_192, nativeContextWindow), {
      minimum: 4_096,
      maximum: nativeContextWindow,
    });
    const maxOutputTokens = await chooseInteger(readline, "Maximum tokens in the worker's final output", Math.min(768, contextWindow - 1), {
      minimum: 256,
      maximum: contextWindow - 1,
    });
    const compactionReserveTokens = await chooseInteger(readline, "Tokens reserved before context compaction", Math.max(maxOutputTokens, Math.min(1_536, Math.floor(contextWindow / 4))), {
      minimum: maxOutputTokens,
      maximum: contextWindow - 1,
    });
    const compactionKeepRecentTokens = await chooseInteger(readline, "Recent tool-evidence tokens kept during compaction", Math.min(1_536, Math.floor(contextWindow / 4)), {
      minimum: 256,
      maximum: contextWindow - 1,
    });
    const maxCommands = await chooseInteger(readline, "Maximum repository operations per delegation", 2, { minimum: 1, maximum: 100 });
    const maxDelegationsPerTurn = await chooseInteger(readline, "Maximum local delegations per user request", 1, { minimum: 1, maximum: 5 });
    const commandOutputBytes = await chooseInteger(readline, "Maximum bytes returned by each repository operation", 8_192, { minimum: 1_024, maximum: 1_048_576 });
    const timeoutSeconds = await chooseInteger(readline, "Maximum seconds per delegation", 45, { minimum: 10, maximum: 3_600 });
    const maxResultChars = await chooseInteger(readline, "Maximum summary characters sent back to the frontier", 2_000, { minimum: 1_000, maximum: 100_000 });

    if (!options.portable && !runtime.hasConfiguredAuth("openai-codex")) {
      const authenticate = await yesNo(readline, "ChatGPT OAuth is not configured. Authenticate now?", true);
      if (!authenticate) throw new Error("Setup was not saved because the selected frontier provider is not authenticated.");
      await runtime.login("openai-codex", "oauth", {
        prompt: (prompt) => authPrompt(readline, prompt),
        notify: authNotification,
      });
    }

    const config: SavedConfig = {
      version: 1,
      frontier: frontier === undefined
        ? existing?.frontier ?? { model: `${frontierModels[0]!.provider}/${frontierModels[0]!.id}`, thinking: frontierThinking }
        : { model: `${frontier.provider}/${frontier.id}`, thinking: frontierThinking },
      local: {
        model: `ollama/${local.name}`,
        thinking: localThinking,
        ollamaHost: host,
        contextWindow,
        maxOutputTokens,
        nativeContextWindow,
        capabilities: local.capabilities,
      },
      sidecar: {
        interruptionMode,
        decisionTimeoutMilliseconds,
        minimumReasoningCharacters,
      },
      worker: {
        contextMode: "fresh-per-delegation",
        timeoutSeconds,
        maxDelegationsPerTurn,
        maxFollowUpDelegations: 1,
        maxCommands,
        commandOutputBytes,
        maxResultChars,
        compactionReserveTokens,
        compactionKeepRecentTokens,
      },
    };
    await writeSavedConfig(config, cwd);
    stdout.write(`\nSaved ${configPath(cwd)}. No credentials were written to the project.\n`);
    return config;
  } finally {
    readline.close();
    await ollama.stop();
  }
}

export async function runStatus(cwd = process.cwd()): Promise<void> {
  const config = await readSavedConfig(cwd);
  const binary = await findOllamaBinary();
  const version = binary === undefined ? undefined : await getOllamaVersion(binary);
  const host = config?.local.ollamaHost ?? "http://127.0.0.1:11434";
  const running = await isOllamaRunning(host);
  const runtime = await ModelRuntime.create();
  stdout.write(`Configuration: ${config === undefined ? `missing (${configPath(cwd)})` : configPath(cwd)}\n`);
  stdout.write(`Ollama binary: ${binary === undefined ? "not found" : `${binary} (version ${version})`}\n`);
  stdout.write(`Ollama service: ${running ? `running at ${host}` : `stopped at ${host}`}\n`);
  stdout.write(`ChatGPT OAuth: ${runtime.hasConfiguredAuth("openai-codex") ? "configured" : "not configured"}\n`);
  if (config !== undefined) {
    stdout.write(`Frontier: ${config.frontier.model} (reasoning ${config.frontier.thinking})\n`);
    stdout.write(`Local: ${config.local.model} (reasoning ${config.local.thinking})\n`);
    stdout.write(`Sidecar: ${config.sidecar.interruptionMode}; decision timeout ${config.sidecar.decisionTimeoutMilliseconds}ms; starts after ${config.sidecar.minimumReasoningCharacters} exposed reasoning character(s)\n`);
    stdout.write(`Local context: fresh per delegation; ${config.local.contextWindow.toLocaleString()} tokens; final output ${config.local.maxOutputTokens.toLocaleString()} tokens\n`);
    stdout.write(`Compaction: reserve ${config.worker.compactionReserveTokens.toLocaleString()}; keep recent evidence ${config.worker.compactionKeepRecentTokens.toLocaleString()} tokens\n`);
    stdout.write(`Tool budget: adaptive direct/local route; ${config.worker.maxDelegationsPerTurn} delegation(s); ${config.worker.maxCommands} repository operations; ${config.worker.commandOutputBytes.toLocaleString()} bytes/operation; ${config.worker.timeoutSeconds}s\n`);
  }
}
