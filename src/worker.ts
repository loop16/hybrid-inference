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
import { ArtifactStore } from "./artifacts.js";
import { lastAssistantText, truncateText, usageSummary } from "./messages.js";
import { createRepositoryTools } from "./repository-tools.js";
import type { EvidenceObligation } from "./controller.js";
import { assessCoverage, evidenceClaimsFromText, type EvidenceClaim, type EvidenceCoverage } from "./evidence.js";

export interface WorkerRequest {
  objective: string;
  scope?: string[];
  constraints?: string[];
  evidence?: string[];
  maxCommands?: number;
  commandOutputBytes?: number;
  maxResultChars?: number;
  timeoutSeconds?: number;
  obligations?: EvidenceObligation[];
  explorationMode?: "fast" | "thorough";
}

export interface WorkerResponse {
  status: "completed" | "failed" | "timed_out";
  summary: string;
  artifactId: string;
  commandsRun: number;
  localUsage: ReturnType<typeof usageSummary>;
  resultTruncated: boolean;
  evidenceLedger: EvidenceClaim[];
  coverage: EvidenceCoverage;
  durationMs: number;
  kind: "worker" | "merged" | "literal-follow-up" | "literal-coverage-repair";
}

interface EvidenceLine {
  path: string;
  line: number;
  text: string;
}

function obligationVocabulary(obligation: EvidenceObligation): string[] {
  const generic = obligation.coverageTerms ?? [];
  const genericSet = new Set(generic.map((term) => term.toLowerCase()));
  return [...new Set([
    ...obligation.searchTerms.filter((term) => !genericSet.has(term.toLowerCase())),
    ...generic,
    ...obligation.searchTerms,
  ])].slice(0, 8);
}

export function buildEvidenceDigest(messages: readonly unknown[], maxChars: number): string {
  const queryTerms: string[] = [];
  const evidence: EvidenceLine[] = [];
  for (const message of messages) {
    if (typeof message !== "object" || message === null) continue;
    const entry = message as { role?: string; content?: unknown };
    if (!Array.isArray(entry.content)) continue;
    for (const part of entry.content) {
      if (typeof part !== "object" || part === null) continue;
      const block = part as { type?: string; name?: string; arguments?: unknown; text?: string };
      if (entry.role === "assistant" && block.type === "toolCall" && (block.name === "search_project" || block.name === "search_symbols" || block.name === "find_references")) {
        const args = block.arguments as { query?: unknown; symbol?: unknown } | undefined;
        const value = typeof args?.query === "string" ? args.query : typeof args?.symbol === "string" ? args.symbol : "";
        queryTerms.push(...value.toLowerCase().split(/[^a-z0-9_-]+/).filter((term) => term.length >= 3));
      }
      if (entry.role !== "toolResult" || block.type !== "text" || typeof block.text !== "string") continue;
      for (const line of block.text.split(/\r?\n/)) {
        const match = line.match(/^(.+):(\d+):(.*)$/);
        if (match === null) continue;
        evidence.push({ path: match[1]!, line: Number.parseInt(match[2]!, 10), text: match[3]!.trim() });
      }
    }
  }
  if (evidence.length === 0 || maxChars <= 0) return "";

  const selected: EvidenceLine[] = [];
  const seen = new Set<string>();
  const add = (line: EvidenceLine) => {
    const key = `${line.path}:${line.line}`;
    if (seen.has(key)) return;
    seen.add(key);
    selected.push(line);
  };
  // Path matches are precise, so both path tiers rank ahead of text matches;
  // generic query terms (cache, timeout) hit too many lines to lead the budget.
  const distinctTerms = [...new Set(queryTerms)];
  for (const term of distinctTerms) {
    const first = evidence.find((line) => line.path.toLowerCase().includes(term));
    if (first !== undefined) add(first);
  }
  for (const term of distinctTerms) {
    const matching = evidence.filter((line) => line.path.toLowerCase().includes(term));
    if (matching[1] !== undefined) add(matching[1]);
  }
  for (const term of distinctTerms) {
    const first = evidence.find((line) => line.text.toLowerCase().includes(term));
    if (first !== undefined) add(first);
  }
  for (const line of evidence) add(line);

  const output: string[] = [];
  let used = 0;
  for (const line of selected) {
    const formatted = `${line.path}:${line.line}: ${line.text}`;
    if (used + formatted.length + 1 > maxChars) continue;
    output.push(formatted);
    used += formatted.length + 1;
  }
  return output.join("\n");
}

interface WorkerResources {
  settingsManager: SettingsManager;
  resourceLoader: DefaultResourceLoader;
}

export class WorkerService {
  private readonly workerAgentDir: string;
  private readonly resources = new Map<string, Promise<WorkerResources>>();

  constructor(
    private readonly config: HarnessConfig,
    private readonly modelRuntime: ModelRuntime,
    private readonly localModel: Model<any>,
    private readonly artifacts: ArtifactStore,
    private readonly onComplete?: (response: WorkerResponse) => void,
  ) {
    this.workerAgentDir = path.join(config.stateDir, "worker-agent");
  }

  // The system prompt varies only with the command limit, so resource loaders
  // are built once per limit and reused across delegations; sessions stay fresh.
  private loadResources(commandLimit: number, explorationMode: "fast" | "thorough"): Promise<WorkerResources> {
    const resourceKey = `${commandLimit}:${explorationMode}`;
    let cached = this.resources.get(resourceKey);
    if (cached === undefined) {
      cached = (async (): Promise<WorkerResources> => {
        await mkdir(this.workerAgentDir, { recursive: true, mode: 0o700 });
        const explorationPolicy = commandLimit <= 2 && explorationMode === "fast"
          ? [
              "Fast path: call search_project once with one combined regex. If those line-addressable matches support the objective, answer immediately without a read.",
              "Call read_project_spans or read_project_files at most once, and only when exact surrounding code that is absent from the search result is required for correctness.",
              "Do not repeat searches or reads.",
            ]
          : [
              `Complex-task path: use up to ${commandLimit} operations to cover every requested layer.`,
              "Use distinct combined searches for separate subsystems or languages, then batch exact match neighborhoods into read_project_spans. Use read_project_files only for a shared range.",
              "Track the requested stages explicitly and stop only after each has line-addressable evidence or the operation budget is exhausted.",
            ];
        const settingsManager = SettingsManager.inMemory({
          compaction: {
            enabled: true,
            reserveTokens: this.config.worker.compactionReserveTokens,
            keepRecentTokens: this.config.worker.compactionKeepRecentTokens,
          },
        });
        const resourceLoader = new DefaultResourceLoader({
          cwd: this.config.cwd,
          agentDir: this.workerAgentDir,
          settingsManager,
          noExtensions: true,
          noSkills: true,
          noPromptTemplates: true,
          noThemes: true,
          noContextFiles: true,
          systemPrompt: [
            "You are a local, read-only repository exploration worker.",
            "Your context is intentionally isolated: you receive only the context packet below, this system policy, and tool results from this delegation.",
            commandLimit <= 2 && explorationMode === "fast"
              ? "Use search_project for concepts and read_project_spans (or read_project_files) for exact surrounding code."
              : "Use search_symbols for a named definition, find_references for its callers, trace_imports for module edges, search_project for concepts, and read_project_spans for exact surrounding code.",
            ...explorationPolicy,
            "Do not narrate your plan. Call tools promptly, stop searching once the evidence is sufficient, and keep the final evidence packet under 350 words.",
            "When a tool says the command budget is exhausted, do not call another tool; immediately return the best supported summary.",
            "If a read is necessary, prefer exact spans around relevant matches and batch them into one call.",
            "Do not guess file contents. Do not attempt writes, network access, package installation, or process control.",
            "Stop when the objective is supported or the command budget is nearly exhausted.",
            "FINAL FORMAT REQUIREMENT: every evidence bullet must use `project/path:line — claim`; file-only bullets are invalid.",
            "Copy the line numbers already present in tool results. Never claim line evidence was absent when numbered tool output was returned.",
            "Return a concise summary, exact path:line evidence, commands run, and uncertainties.",
          ].join("\n"),
        });
        await resourceLoader.reload();
        return { settingsManager, resourceLoader };
      })();
      this.resources.set(resourceKey, cached);
    }
    return cached;
  }

  async run(request: WorkerRequest, parentSignal?: AbortSignal): Promise<WorkerResponse> {
    const started = performance.now();
    const commandLimit = Math.min(request.maxCommands ?? this.config.worker.maxCommands, this.config.worker.maxCommands);
    const commandOutputBytes = Math.min(
      request.commandOutputBytes ?? this.config.worker.commandOutputBytes,
      this.config.worker.commandOutputBytes,
    );
    const timeoutSeconds = Math.min(request.timeoutSeconds ?? this.config.worker.timeoutSeconds, this.config.worker.timeoutSeconds);
    const workerCwd = this.config.cwd;
    const explorationMode = request.explorationMode ?? "fast";
    const repositoryTools = createRepositoryTools({
      cwd: workerCwd,
      maxOperations: commandLimit,
      maxOutputBytes: commandOutputBytes,
    });
    // Fast-mode workers follow a fixed search-then-read policy, so they only
    // carry the schemas that policy uses: fewer prefill tokens per round trip
    // and fewer wrong-tool choices for a small model. Thorough mode keeps the
    // full semantic toolset.
    const fastToolNames = new Set(["search_project", "read_project_spans", "read_project_files"]);
    const activeToolNames = explorationMode === "fast" && commandLimit <= 2
      ? repositoryTools.names.filter((name) => fastToolNames.has(name))
      : repositoryTools.names;
    const activeTools = repositoryTools.tools.filter((tool) => (activeToolNames as readonly string[]).includes(tool.name));
    const { settingsManager, resourceLoader } = await this.loadResources(commandLimit, explorationMode);

    const { session } = await createAgentSession({
      cwd: this.config.cwd,
      agentDir: this.workerAgentDir,
      modelRuntime: this.modelRuntime,
      model: this.localModel,
      thinkingLevel: this.config.local.thinking,
      tools: activeToolNames,
      customTools: activeTools,
      resourceLoader,
      sessionManager: SessionManager.inMemory(this.config.cwd),
      settingsManager,
    });
    const preservedToolTrace: unknown[] = [];
    session.subscribe((event) => {
      if (event.type === "tool_execution_start") {
        preservedToolTrace.push({
          role: "assistant",
          content: [{ type: "toolCall", name: event.toolName, arguments: event.args }],
        });
      } else if (event.type === "tool_execution_end") {
        const result = event.result as { content?: unknown } | undefined;
        preservedToolTrace.push({
          role: "toolResult",
          content: Array.isArray(result?.content) ? result.content : [],
        });
      }
    });

    const abortFromParent = () => { void session.abort(); };
    parentSignal?.addEventListener("abort", abortFromParent, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      void session.abort();
    }, timeoutSeconds * 1_000);

    const prompt = [
      "LOCAL CONTEXT PACKET (nothing from the supervisor conversation is implicit)",
      `Objective: ${request.objective}`,
      `Allowed scope: ${request.scope?.length ? request.scope.join(", ") : "the current repository"}`,
      `Constraints: ${request.constraints?.length ? request.constraints.join("; ") : "the read-only worker policy only"}`,
      `Prior evidence supplied by supervisor: ${request.evidence?.length ? request.evidence.join("\n- ") : "none"}`,
      `Required evidence obligations:\n${request.obligations?.length
        ? request.obligations.map((obligation) => `- ${obligation.label}: ${obligationVocabulary(obligation).join(" | ")}`).join("\n")
        : "- exact objective only"}`,
      `Command budget: ${commandLimit}`,
      `Per-operation output budget: ${commandOutputBytes} bytes`,
      "Success criteria: return enough exact, line-addressable evidence for a stronger supervisor model to make the next decision without receiving the raw exploration transcript.",
    ].join("\n");

    let failure: string | undefined;
    try {
      await session.prompt(prompt, { expandPromptTemplates: false, source: "rpc" });
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    } finally {
      clearTimeout(timer);
      parentSignal?.removeEventListener("abort", abortFromParent);
    }

    const messages = session.messages;
    const finalText = lastAssistantText(messages);
    const localUsage = usageSummary(messages);
    const traceText = preservedToolTrace.flatMap((message) => {
      if (typeof message !== "object" || message === null) return [];
      const content = (message as { content?: unknown }).content;
      if (!Array.isArray(content)) return [];
      return content.flatMap((part) => typeof part === "object" && part !== null && typeof (part as { text?: unknown }).text === "string"
        ? [(part as { text: string }).text]
        : []);
    }).join("\n");
    const evidenceLedger = await evidenceClaimsFromText(this.config.cwd, traceText, request.obligations ?? []);
    const coverage = assessCoverage(request.obligations ?? [], evidenceLedger);
    const artifactId = await this.artifacts.write({
      objective: request.objective,
      scope: request.scope ?? [],
      constraints: request.constraints ?? [],
      evidence: request.evidence ?? [],
      obligations: request.obligations ?? [],
      contextPolicy: {
        mode: this.config.worker.contextMode,
        contextWindow: this.config.local.contextWindow,
        maxOutputTokens: this.config.local.maxOutputTokens,
        compactionReserveTokens: this.config.worker.compactionReserveTokens,
        compactionKeepRecentTokens: this.config.worker.compactionKeepRecentTokens,
        commandOutputBytes,
        commandLimit,
      },
      model: `${this.localModel.provider}/${this.localModel.id}`,
      status: timedOut ? "timed_out" : failure === undefined ? "completed" : "failed",
      failure,
      commandsRun: repositoryTools.operations(),
      localUsage,
      evidenceLedger,
      coverage,
      durationMs: Math.round(performance.now() - started),
      kind: "worker",
      preservedToolTrace,
      messages,
    });
    session.dispose();

    const fallback = failure === undefined ? "The worker returned no text." : `Local worker failed: ${failure}`;
    const resultLimit = Math.min(request.maxResultChars ?? this.config.worker.maxResultChars, this.config.worker.maxResultChars);
    const summaryLimit = Math.max(500, Math.floor(resultLimit * 0.55));
    const limitedSummary = truncateText(finalText || fallback, summaryLimit);
    const digest = buildEvidenceDigest([...messages, ...preservedToolTrace], Math.max(0, resultLimit - limitedSummary.text.length - 32));
    const combined = evidenceLedger.some((claim) => claim.verified)
      ? limitedSummary.text
      : digest.length > 0
      ? `${limitedSummary.text}\n\nVERBATIM EVIDENCE DIGEST\n${digest}`
      : limitedSummary.text;
    const limited = truncateText(combined, resultLimit);
    const response: WorkerResponse = {
      status: timedOut ? "timed_out" : failure === undefined ? "completed" : "failed",
      summary: limited.text,
      artifactId,
      commandsRun: repositoryTools.operations(),
      localUsage,
      resultTruncated: limited.truncated || limitedSummary.truncated,
      evidenceLedger,
      coverage,
      durationMs: Math.round(performance.now() - started),
      kind: "worker",
    };
    this.onComplete?.(response);
    return response;
  }
}
