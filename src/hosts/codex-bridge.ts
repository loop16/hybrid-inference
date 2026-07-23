import { REPOSITORY_TOOL_NAMES, REPOSITORY_TOOL_SPECS, parseRepositoryOperation } from "../repository-contract.js";
import { PORTABLE_SUPERVISOR_INSTRUCTIONS } from "../host-instructions.js";
import type { PortableHybridService } from "../portable-service.js";

export type JsonRpcMessage = Record<string, unknown> & { id?: string | number; method?: string; params?: unknown };

export interface CodexHybridActivity {
  id: string;
  threadId: string;
  turnId: string;
  tool: (typeof REPOSITORY_TOOL_NAMES)[number];
  displayArguments: Record<string, unknown>;
  localModel: string;
  startedAtMs: number;
  durationMs?: number;
  route?: "direct" | "takeover" | "follow-up" | "exhausted" | "failed";
  localTokens?: number;
  coverage?: number;
  error?: string;
}

export interface CodexHybridBridgeOptions {
  localModel?: string;
  onActivityStarted?: (activity: CodexHybridActivity) => void;
  onActivityCompleted?: (activity: CodexHybridActivity) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function params(message: JsonRpcMessage): Record<string, unknown> {
  if (!isRecord(message.params)) {
    message.params = {};
    return message.params as Record<string, unknown>;
  }
  return message.params;
}

function userRequest(value: unknown): string {
  if (!Array.isArray(value)) return "";
  return value.flatMap((item) => {
    if (!isRecord(item) || item.type !== "text" || typeof item.text !== "string") return [];
    return [item.text];
  }).join("\n").trim();
}

function hybridTool(name: unknown): name is (typeof REPOSITORY_TOOL_NAMES)[number] {
  return typeof name === "string" && REPOSITORY_TOOL_NAMES.includes(name as (typeof REPOSITORY_TOOL_NAMES)[number]);
}

function compactDisplayArguments(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) return {};
  const compact: Record<string, unknown> = {};
  for (const [key, argument] of Object.entries(value)) {
    if (typeof argument === "string") compact[key] = argument.length > 80 ? `${argument.slice(0, 77)}...` : argument;
    else if (typeof argument === "number" || typeof argument === "boolean" || argument === null) compact[key] = argument;
    else if (Array.isArray(argument)) compact[key] = `${argument.length} item${argument.length === 1 ? "" : "s"}`;
  }
  return compact;
}

export function codexDynamicTools(): Array<Record<string, unknown>> {
  return REPOSITORY_TOOL_SPECS.map((spec) => ({
    type: "function",
    name: spec.name,
    description: spec.description,
    inputSchema: spec.inputSchema,
  }));
}

/** Converts Codex app-server protocol events into the portable Hybrid API. */
export class CodexHybridBridge {
  constructor(
    private readonly service: PortableHybridService,
    private readonly options: CodexHybridBridgeOptions = {},
  ) {}

  decorateClientMessage(message: JsonRpcMessage): JsonRpcMessage {
    if (message.method === "initialize") {
      const value = params(message);
      const capabilities = isRecord(value.capabilities) ? value.capabilities : {};
      value.capabilities = { ...capabilities, experimentalApi: true };
    } else if (message.method === "thread/start") {
      const value = params(message);
      const currentTools = Array.isArray(value.dynamicTools) ? value.dynamicTools : [];
      const hybridNames = new Set(REPOSITORY_TOOL_NAMES);
      value.dynamicTools = [
        ...currentTools.filter((entry) => !isRecord(entry) || typeof entry.name !== "string" || !hybridNames.has(entry.name as never)),
        ...codexDynamicTools(),
      ];
      const existing = typeof value.developerInstructions === "string" ? value.developerInstructions.trim() : "";
      value.developerInstructions = [existing, PORTABLE_SUPERVISOR_INSTRUCTIONS].filter(Boolean).join("\n\n");
    } else if (message.method === "turn/start") {
      const value = params(message);
      if (typeof value.threadId === "string") this.service.beginTurn(value.threadId, userRequest(value.input));
    }
    return message;
  }

  async handleServerMessage(message: JsonRpcMessage): Promise<{ handled: boolean; response?: JsonRpcMessage }> {
    if ((message.method === "item/started" || message.method === "item/completed") && isRecord(message.params)) {
      const item = isRecord(message.params.item) ? message.params.item : undefined;
      if (item?.type === "dynamicToolCall" && item.namespace === null && hybridTool(item.tool)) {
        // The installed TUI currently hides dynamic-tool items. The runner
        // mirrors these calls into a native MCP-style lifecycle row instead.
        return { handled: true };
      }
    }
    if (message.method === "item/reasoning/summaryTextDelta") {
      const value = params(message);
      if (typeof value.threadId === "string" && typeof value.delta === "string") {
        this.service.observeReasoning(value.threadId, value.delta);
      }
      return { handled: false };
    }
    if (message.method === "turn/completed") {
      const value = params(message);
      if (typeof value.threadId === "string") this.service.finishTurn(value.threadId);
      return { handled: false };
    }
    if (message.method !== "item/tool/call") return { handled: false };

    const value = params(message);
    if (
      value.namespace !== null
      || !hybridTool(value.tool)
      || typeof value.threadId !== "string"
      || typeof value.turnId !== "string"
      || typeof value.callId !== "string"
      || message.id === undefined
    ) {
      return { handled: false };
    }
    const startedAtMs = Date.now();
    const activity: CodexHybridActivity = {
      id: `hybrid-${value.callId}`,
      threadId: value.threadId,
      turnId: value.turnId,
      tool: value.tool,
      displayArguments: compactDisplayArguments(value.arguments),
      localModel: this.options.localModel ?? "local model",
      startedAtMs,
    };
    this.options.onActivityStarted?.(activity);
    const telemetryBefore = this.service.telemetry(value.threadId);
    const tokensBefore = (telemetryBefore?.sidecarRuns ?? []).reduce((total, run) => total + run.usage.total, 0)
      + (telemetryBefore?.localRuns ?? []).reduce((total, run) => total + run.localUsage.total, 0);
    try {
      const operation = parseRepositoryOperation(value.tool, value.arguments);
      const result = await this.service.handleOperation(value.threadId, operation);
      const telemetry = this.service.telemetry(value.threadId);
      const tokensAfter = (telemetry?.sidecarRuns ?? []).reduce((total, run) => total + run.usage.total, 0)
        + (telemetry?.localRuns ?? []).reduce((total, run) => total + run.localUsage.total, 0);
      const latestCoverage = result.route === "takeover" || result.route === "follow-up"
        ? telemetry?.localRuns.at(-1)?.coverage.ratio
        : undefined;
      this.options.onActivityCompleted?.({
        ...activity,
        route: result.route,
        durationMs: Date.now() - startedAtMs,
        localTokens: Math.max(0, tokensAfter - tokensBefore),
        ...(latestCoverage === undefined ? {} : { coverage: latestCoverage }),
      });
      return {
        handled: true,
        response: {
          id: message.id,
          result: {
            // Activity is rendered separately by the runner's native
            // lifecycle row, so tool content stays evidence-only.
            contentItems: [{ type: "inputText", text: result.text }],
            success: true,
          },
        },
      };
    } catch (error) {
      const errorText = error instanceof Error ? error.message : String(error);
      this.options.onActivityCompleted?.({
        ...activity,
        route: "failed",
        durationMs: Date.now() - startedAtMs,
        error: errorText,
      });
      return {
        handled: true,
        response: {
          id: message.id,
          result: {
            contentItems: [{ type: "inputText", text: `Hybrid tool failed: ${errorText}` }],
            success: false,
          },
        },
      };
    }
  }
}
