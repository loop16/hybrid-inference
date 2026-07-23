import { mkdir } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  createAgentSession,
  DefaultResourceLoader,
  type ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai";
import type { HarnessConfig } from "./config.js";
import { lastAssistantText, usageSummary, type UsageSummary } from "./messages.js";

export interface SidecarObservation {
  userRequest: string;
  reasoningSummary: string;
  toolName: string;
  toolArguments: unknown;
  frontierOperations: number;
}

export interface SidecarDecision {
  toolName: string;
  action: "allow" | "takeover";
  reason: string;
  objective: string;
  usage: UsageSummary;
  durationMs: number;
  reasoningCharsObserved: number;
  parseFallback: boolean;
  timedOut: boolean;
  error?: string;
  source: "local-model" | "deterministic-policy";
}

export function parseSidecarDecision(text: string, fallbackObjective: string): Pick<SidecarDecision, "action" | "reason" | "objective" | "parseFallback"> {
  const match = text.match(/\{[\s\S]*\}/);
  if (match !== null) {
    try {
      const parsed = JSON.parse(match[0]) as Record<string, unknown>;
      if (parsed.action === "allow" || parsed.action === "takeover") {
        const rawObjective = typeof parsed.objective === "string" ? parsed.objective.trim() : "";
        const objectiveIsPlaceholder = /^(?:complete\s+)?takeover objective\.?$/i.test(rawObjective)
          || /^(?:the\s+)?user(?:'s)? request\.?$/i.test(rawObjective);
        return {
          action: parsed.action,
          reason: typeof parsed.reason === "string" ? parsed.reason.slice(0, 300) : "Local arbiter decision.",
          objective: rawObjective && !objectiveIsPlaceholder ? rawObjective.slice(0, 1_500) : fallbackObjective,
          parseFallback: false,
        };
      }
    } catch {
      // Fall through to the safe default below.
    }
  }
  return { action: "allow", reason: "Arbiter output was not valid JSON; allowed the guarded call.", objective: fallbackObjective, parseFallback: true };
}

interface SidecarResources {
  settingsManager: SettingsManager;
  resourceLoader: DefaultResourceLoader;
}

export class SidecarService {
  private readonly agentDir: string;
  private resources: Promise<SidecarResources> | undefined;

  constructor(
    private readonly config: HarnessConfig,
    private readonly modelRuntime: ModelRuntime,
    private readonly localModel: Model<any>,
  ) {
    this.agentDir = path.join(config.stateDir, "sidecar-agent");
  }

  // The system prompt and settings are static, so the resource loader is built
  // once per service instead of per decision; only sessions stay per-inspect.
  private loadResources(): Promise<SidecarResources> {
    this.resources ??= (async (): Promise<SidecarResources> => {
      await mkdir(this.agentDir, { recursive: true, mode: 0o700 });
      const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false } });
      const resourceLoader = new DefaultResourceLoader({
        cwd: this.config.cwd,
        agentDir: this.agentDir,
        settingsManager,
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        systemPrompt: [
        "You are a fast local sidecar supervising a stronger frontier coding agent.",
        "You see only an observable reasoning summary and, when available, a proposed guarded repository operation; you never see private chain-of-thought.",
        "When the operation is frontier_planning, decide whether repository evidence gathering should be preempted before the frontier spends a tool loop on it.",
        "Choose takeover for broad multi-file exploration, flow tracing, iterative discovery, or evidence that should be searched and compressed locally.",
        "Choose allow when the request primarily requires frontier judgment, or when it asks for one exact bounded lookup such as one symbol, file, definition, or line number.",
        "An exact 'which file and line' request is always allow; a multi-file 'trace/find the flow' request is takeover.",
        "For a concrete search_project/read_project_files proposal, also choose takeover when the proposal is broad, repeated, or likely to require follow-up exploration.",
        "Routing example: user='Which file defines NextAuth and on what line?' -> action=allow.",
        "Routing example: user='Trace the authentication flow across the application with citations' -> action=takeover.",
        "Base the route on the USER REQUEST first; a generic reasoning summary such as 'inspect the repository' does not turn an exact lookup into a broad task.",
        "Return exactly one JSON object and no markdown: {\"action\":\"allow|takeover\",\"reason\":\"short reason\",\"objective\":\"complete takeover objective\"}.",
      ].join("\n"),
      });
      await resourceLoader.reload();
      return { settingsManager, resourceLoader };
    })();
    return this.resources;
  }

  /** Never throws: any failure is returned as a recorded fail-open allow decision. */
  async inspect(observation: SidecarObservation, parentSignal?: AbortSignal): Promise<SidecarDecision> {
    const started = performance.now();
    const fallbackObjective = `Answer this repository request with exact evidence: ${observation.userRequest}`;
    const base = {
      toolName: observation.toolName,
      reasoningCharsObserved: observation.reasoningSummary.length,
    };
    let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
    let timedOut = false;
    let timeout: NodeJS.Timeout | undefined;
    const abort = () => { void session?.abort(); };
    try {
      const { settingsManager, resourceLoader } = await this.loadResources();
      ({ session } = await createAgentSession({
        cwd: this.config.cwd,
        agentDir: this.agentDir,
        modelRuntime: this.modelRuntime,
        model: this.localModel,
        thinkingLevel: "off",
        tools: [],
        customTools: [],
        resourceLoader,
        sessionManager: SessionManager.inMemory(this.config.cwd),
        settingsManager,
      }));
      parentSignal?.addEventListener("abort", abort, { once: true });
      timeout = setTimeout(() => {
        timedOut = true;
        void session?.abort();
      }, Math.min(this.config.sidecar.decisionTimeoutMilliseconds, this.config.worker.timeoutSeconds * 1_000));
      await session.prompt([
        `USER REQUEST:\n${observation.userRequest.slice(0, 2_000)}`,
        `OBSERVABLE REASONING SUMMARY:\n${observation.reasoningSummary.slice(-2_000) || "<none exposed>"}`,
        `PROPOSED OPERATION ${observation.frontierOperations + 1}: ${observation.toolName}`,
        `ARGUMENTS: ${JSON.stringify(observation.toolArguments).slice(0, 2_000)}`,
      ].join("\n\n"), { expandPromptTemplates: false, source: "rpc" });
      const parsed = parseSidecarDecision(lastAssistantText(session.messages), fallbackObjective);
      return {
        ...parsed,
        ...base,
        reason: timedOut ? `Timed out after ${this.config.sidecar.decisionTimeoutMilliseconds}ms; allowed the guarded call.` : parsed.reason,
        action: timedOut ? "allow" : parsed.action,
        usage: usageSummary(session.messages),
        durationMs: Math.round(performance.now() - started),
        timedOut,
        source: "local-model",
      };
    } catch (error) {
      return {
        ...base,
        action: "allow",
        reason: "Sidecar failed; allowed the guarded call.",
        objective: fallbackObjective,
        usage: session === undefined ? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } : usageSummary(session.messages),
        durationMs: Math.round(performance.now() - started),
        parseFallback: true,
        timedOut,
        source: "local-model",
        error: error instanceof Error ? error.message : String(error),
      };
    } finally {
      clearTimeout(timeout);
      parentSignal?.removeEventListener("abort", abort);
      session?.dispose();
    }
  }
}
