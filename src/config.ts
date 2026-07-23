import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];
export const INTERRUPTION_MODES = ["tool-boundary", "abort-resume"] as const;
export type InterruptionMode = (typeof INTERRUPTION_MODES)[number];

export interface SavedConfig {
  version: 1;
  frontier: {
    model: string;
    thinking: ThinkingLevel;
  };
  local: {
    model: string;
    thinking: ThinkingLevel;
    ollamaHost: string;
    contextWindow: number;
    maxOutputTokens: number;
    nativeContextWindow: number;
    capabilities: string[];
  };
  sidecar: {
    interruptionMode: InterruptionMode;
    decisionTimeoutMilliseconds: number;
    minimumReasoningCharacters: number;
  };
  worker: {
    contextMode: "fresh-per-delegation";
    timeoutSeconds: number;
    maxDelegationsPerTurn: number;
    maxFollowUpDelegations: number;
    maxCommands: number;
    commandOutputBytes: number;
    maxResultChars: number;
    compactionReserveTokens: number;
    compactionKeepRecentTokens: number;
  };
}

export interface HarnessConfig extends SavedConfig {
  cwd: string;
  stateDir: string;
}

export interface ModelRef {
  provider: string;
  id: string;
}

export function parseModelRef(value: string): ModelRef {
  const slash = value.indexOf("/");
  if (slash <= 0 || slash === value.length - 1) {
    throw new Error(`Model must use provider/model format; received ${JSON.stringify(value)}.`);
  }
  return { provider: value.slice(0, slash), id: value.slice(slash + 1) };
}

export function configPath(cwd = process.cwd()): string {
  return path.join(cwd, ".hybrid", "config.json");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positiveInteger(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) throw new Error(`${label} must be a positive integer.`);
  return value as number;
}

function nonNegativeInteger(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new Error(`${label} must be a non-negative integer.`);
  return value as number;
}

function stringValue(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${label} must be a non-empty string.`);
  return value;
}

function thinkingValue(value: unknown, label: string): ThinkingLevel {
  if (!THINKING_LEVELS.includes(value as ThinkingLevel)) {
    throw new Error(`${label} must be one of: ${THINKING_LEVELS.join(", ")}.`);
  }
  return value as ThinkingLevel;
}

function interruptionModeValue(value: unknown): InterruptionMode {
  if (!INTERRUPTION_MODES.includes(value as InterruptionMode)) {
    throw new Error(`sidecar.interruptionMode must be one of: ${INTERRUPTION_MODES.join(", ")}.`);
  }
  return value as InterruptionMode;
}

export function validateSavedConfig(value: unknown): SavedConfig {
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.frontier) || !isRecord(value.local) || !isRecord(value.worker)) {
    throw new Error("Unsupported or malformed .hybrid/config.json. Run `hybrid setup` to replace it.");
  }
  const capabilities = value.local.capabilities;
  if (!Array.isArray(capabilities) || capabilities.some((item) => typeof item !== "string")) {
    throw new Error("local.capabilities must be a string array.");
  }
  if (value.worker.contextMode !== "fresh-per-delegation") {
    throw new Error("Only the fresh-per-delegation local context mode is supported in this version.");
  }
  const config: SavedConfig = {
    version: 1,
    frontier: {
      model: stringValue(value.frontier.model, "frontier.model"),
      thinking: thinkingValue(value.frontier.thinking, "frontier.thinking"),
    },
    local: {
      model: stringValue(value.local.model, "local.model"),
      thinking: thinkingValue(value.local.thinking, "local.thinking"),
      ollamaHost: stringValue(value.local.ollamaHost, "local.ollamaHost"),
      contextWindow: positiveInteger(value.local.contextWindow, "local.contextWindow"),
      maxOutputTokens: positiveInteger(value.local.maxOutputTokens, "local.maxOutputTokens"),
      nativeContextWindow: positiveInteger(value.local.nativeContextWindow, "local.nativeContextWindow"),
      capabilities: [...capabilities] as string[],
    },
    sidecar: {
      interruptionMode: interruptionModeValue(isRecord(value.sidecar) ? value.sidecar.interruptionMode ?? "tool-boundary" : "tool-boundary"),
      decisionTimeoutMilliseconds: positiveInteger(isRecord(value.sidecar) ? value.sidecar.decisionTimeoutMilliseconds ?? 3_000 : 3_000, "sidecar.decisionTimeoutMilliseconds"),
      minimumReasoningCharacters: positiveInteger(isRecord(value.sidecar) ? value.sidecar.minimumReasoningCharacters ?? 1 : 1, "sidecar.minimumReasoningCharacters"),
    },
    worker: {
      contextMode: "fresh-per-delegation",
      timeoutSeconds: positiveInteger(value.worker.timeoutSeconds, "worker.timeoutSeconds"),
      maxDelegationsPerTurn: positiveInteger(value.worker.maxDelegationsPerTurn ?? 1, "worker.maxDelegationsPerTurn"),
      maxFollowUpDelegations: nonNegativeInteger(value.worker.maxFollowUpDelegations ?? 1, "worker.maxFollowUpDelegations"),
      maxCommands: positiveInteger(value.worker.maxCommands, "worker.maxCommands"),
      commandOutputBytes: positiveInteger(value.worker.commandOutputBytes, "worker.commandOutputBytes"),
      maxResultChars: positiveInteger(value.worker.maxResultChars, "worker.maxResultChars"),
      compactionReserveTokens: positiveInteger(value.worker.compactionReserveTokens, "worker.compactionReserveTokens"),
      compactionKeepRecentTokens: positiveInteger(value.worker.compactionKeepRecentTokens, "worker.compactionKeepRecentTokens"),
    },
  };
  if (config.local.contextWindow > config.local.nativeContextWindow) {
    throw new Error("local.contextWindow cannot exceed local.nativeContextWindow.");
  }
  if (config.local.maxOutputTokens >= config.local.contextWindow) {
    throw new Error("local.maxOutputTokens must be smaller than local.contextWindow.");
  }
  if (config.worker.compactionReserveTokens < config.local.maxOutputTokens || config.worker.compactionReserveTokens >= config.local.contextWindow) {
    throw new Error("worker.compactionReserveTokens must be at least local.maxOutputTokens and smaller than local.contextWindow.");
  }
  if (config.worker.compactionKeepRecentTokens >= config.local.contextWindow) {
    throw new Error("worker.compactionKeepRecentTokens must be smaller than local.contextWindow.");
  }
  return config;
}

export async function readSavedConfig(cwd = process.cwd()): Promise<SavedConfig | undefined> {
  try {
    return validateSavedConfig(JSON.parse(await readFile(configPath(cwd), "utf8")) as unknown);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export async function writeSavedConfig(config: SavedConfig, cwd = process.cwd()): Promise<void> {
  const validated = validateSavedConfig(config);
  const directory = path.join(cwd, ".hybrid");
  const target = configPath(cwd);
  const temporary = path.join(directory, `config.${process.pid}.tmp`);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(temporary, `${JSON.stringify(validated, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, target);
}

export async function loadConfig(cwd = process.cwd()): Promise<HarnessConfig> {
  const saved = await readSavedConfig(cwd);
  if (saved === undefined) throw new Error(`No hybrid configuration found at ${configPath(cwd)}. Run \`hybrid setup\`.`);
  return { ...saved, cwd, stateDir: path.join(cwd, ".hybrid") };
}

export function localModelsConfig(config: HarnessConfig): object {
  const local = parseModelRef(config.local.model);
  return {
    providers: {
      [local.provider]: {
        baseUrl: `${config.local.ollamaHost.replace(/\/$/, "")}/v1`,
        api: "openai-completions",
        apiKey: "local",
        compat: {
          supportsDeveloperRole: false,
          supportsReasoningEffort: true,
        },
        models: [
          {
            id: local.id,
            name: `${local.id} (local worker)`,
            reasoning: config.local.capabilities.includes("thinking"),
            thinkingLevelMap: {
              off: "none",
              minimal: "low",
              low: "low",
              medium: "medium",
              high: "high",
              xhigh: "high",
              max: "high",
            },
            input: config.local.capabilities.includes("vision") ? ["text", "image"] : ["text"],
            contextWindow: config.local.contextWindow,
            maxTokens: config.local.maxOutputTokens,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          },
        ],
      },
    },
  };
}
