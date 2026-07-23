import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { HarnessConfig } from "./config.js";
import { localModelsConfig, parseModelRef } from "./config.js";
import { ArtifactStore } from "./artifacts.js";
import { WorkerService, type WorkerResponse } from "./worker.js";
import { SidecarService, type SidecarDecision } from "./sidecar.js";
import { warmOllamaModel } from "./ollama.js";
import { executeRepositoryOperation, type RepositoryOperation, type RepositoryOperationResult } from "./repository-tools.js";
import { buildCoverageRepairQuery, buildEvidencePlan, recommendRoute, type EvidencePlan } from "./controller.js";
import { assessCoverage, evidenceClaimsFromText, formatCoverageChecklist, formatEvidenceLedger, mergeEvidenceClaims } from "./evidence.js";

export interface PortableTurnTelemetry {
  sessionId: string;
  userRequest: string;
  plan: EvidencePlan;
  operations: number;
  planningSuperseded: number;
  literalFollowUps: number;
  localBlockingMs: number;
  localRuns: WorkerResponse[];
  sidecarRuns: SidecarDecision[];
}

interface PortableTurnState extends PortableTurnTelemetry {
  reasoningSummary: string;
  takeoverCompleted: boolean;
  delegationsRemaining: number;
  followUpsRemaining: number;
  planningStarted: boolean;
  planningConsumed: boolean;
  planningAbort: AbortController;
  planningTask?: Promise<SidecarDecision | undefined>;
}

export interface PortableOperationResult extends RepositoryOperationResult {
  route: "direct" | "takeover" | "follow-up" | "exhausted";
}

/**
 * Host-neutral tool-boundary controller for Codex and OpenCode.
 *
 * Pi remains the isolated local-model runtime, but no frontier session is
 * created here. Host adapters submit turn/reasoning/tool events and receive a
 * complete replacement tool result.
 */
export class PortableHybridService {
  private readonly turns = new Map<string, PortableTurnState>();
  private readonly artifacts: ArtifactStore;
  private readonly worker: WorkerService;
  private readonly sidecar: SidecarService;
  private readonly localReady: Promise<void>;

  private constructor(
    private readonly config: HarnessConfig,
    runtime: ModelRuntime,
    localModel: NonNullable<ReturnType<ModelRuntime["getModel"]>>,
  ) {
    this.artifacts = new ArtifactStore(config.stateDir);
    this.worker = new WorkerService(config, runtime, localModel, this.artifacts);
    this.sidecar = new SidecarService(config, runtime, localModel);
    const localRef = parseModelRef(config.local.model);
    this.localReady = warmOllamaModel(config.local.ollamaHost, localRef.id).catch(() => undefined);
  }

  static async create(config: HarnessConfig): Promise<PortableHybridService> {
    await mkdir(config.stateDir, { recursive: true, mode: 0o700 });
    const modelsPath = path.join(config.stateDir, "models.json");
    await writeFile(modelsPath, `${JSON.stringify(localModelsConfig(config), null, 2)}\n`, { mode: 0o600 });
    const runtime = await ModelRuntime.create({ modelsPath });
    const localRef = parseModelRef(config.local.model);
    const localModel = runtime.getModel(localRef.provider, localRef.id);
    if (localModel === undefined) throw new Error(`Local model ${config.local.model} was not registered from ${modelsPath}.`);
    return new PortableHybridService(config, runtime, localModel);
  }

  beginTurn(sessionId: string, userRequest: string): PortableTurnTelemetry {
    this.turns.get(sessionId)?.planningAbort.abort();
    const state: PortableTurnState = {
      sessionId,
      userRequest,
      plan: buildEvidencePlan(userRequest),
      operations: 0,
      planningSuperseded: 0,
      literalFollowUps: 0,
      localBlockingMs: 0,
      localRuns: [],
      sidecarRuns: [],
      reasoningSummary: "",
      takeoverCompleted: false,
      delegationsRemaining: this.config.worker.maxDelegationsPerTurn,
      followUpsRemaining: this.config.worker.maxFollowUpDelegations,
      planningStarted: false,
      planningConsumed: false,
      planningAbort: new AbortController(),
    };
    this.turns.set(sessionId, state);
    return state;
  }

  observeReasoning(sessionId: string, delta: string): void {
    const state = this.turns.get(sessionId);
    if (state === undefined || delta.length === 0) return;
    state.reasoningSummary = `${state.reasoningSummary}${delta}`.slice(-8_000);
    if (state.reasoningSummary.length >= this.config.sidecar.minimumReasoningCharacters) this.startPlanning(state);
  }

  finishTurn(sessionId: string): PortableTurnTelemetry | undefined {
    const state = this.turns.get(sessionId);
    state?.planningAbort.abort();
    return state;
  }

  telemetry(sessionId: string): PortableTurnTelemetry | undefined {
    return this.turns.get(sessionId);
  }

  async handleOperation(sessionId: string, operation: RepositoryOperation, signal?: AbortSignal): Promise<PortableOperationResult> {
    if (!this.turns.has(sessionId)) this.beginTurn(sessionId, "");
    const state = this.turns.get(sessionId)!;
    if (state.operations >= this.config.worker.maxCommands) {
      return {
        route: "exhausted",
        text: `Repository-operation budget exhausted (${this.config.worker.maxCommands}). Return the best supported answer now.`,
        details: { budgetExhausted: true },
      };
    }
    state.operations += 1;

    if (state.takeoverCompleted) {
      if (state.followUpsRemaining <= 0) return this.executeDirect(operation, signal);
      const result = await this.runFollowUp(state, operation, signal);
      return {
        route: "follow-up",
        text: this.formatWorkerResult(state, result, "LOCAL FOLLOW-UP EVIDENCE (post-takeover gap fill)"),
        details: { followUp: true, worker: result },
      };
    }

    const planningDecision = await this.boundedPlanningWait(state);
    const decision = planningDecision ?? await this.operationDecision(state, operation, signal);
    if (decision.action === "allow" || state.delegationsRemaining <= 0) return this.executeDirect(operation, signal);

    const result = await this.runTakeover(state, decision, signal);
    return {
      route: "takeover",
      text: this.formatWorkerResult(state, result, `LOCAL SIDECAR TAKEOVER (${decision.reason})`),
      details: { decision, worker: result },
    };
  }

  private async executeDirect(operation: RepositoryOperation, signal?: AbortSignal): Promise<PortableOperationResult> {
    const result = await executeRepositoryOperation({ cwd: this.config.cwd, maxOutputBytes: this.config.worker.commandOutputBytes }, operation, signal);
    return { ...result, route: "direct" };
  }

  private startPlanning(state: PortableTurnState): void {
    if (state.planningStarted || state.delegationsRemaining <= 0) return;
    state.planningStarted = true;
    const observedReasoning = state.reasoningSummary;
    state.planningTask = (async () => {
      const policyRoute = recommendRoute(state.plan);
      let decision: SidecarDecision;
      if (policyRoute !== undefined) {
        decision = this.policyDecision(state, "frontier_planning", policyRoute.action, policyRoute.reason, observedReasoning.length);
      } else {
        await this.localReady;
        if (state.planningAbort.signal.aborted) return undefined;
        decision = await this.sidecar.inspect({
          userRequest: state.userRequest,
          reasoningSummary: observedReasoning,
          toolName: "frontier_planning",
          toolArguments: { phase: "streaming_reasoning" },
          frontierOperations: state.operations,
        }, state.planningAbort.signal);
      }
      if (state.planningAbort.signal.aborted) return undefined;
      state.sidecarRuns.push(decision);
      return decision.error === undefined ? decision : undefined;
    })();
  }

  private async boundedPlanningWait(state: PortableTurnState): Promise<SidecarDecision | undefined> {
    if (state.planningConsumed || state.planningTask === undefined) return undefined;
    state.planningConsumed = true;
    let timer: NodeJS.Timeout | undefined;
    const timedOut = Symbol("planning-timeout");
    const outcome = await Promise.race([
      state.planningTask,
      new Promise<typeof timedOut>((resolve) => {
        timer = setTimeout(() => resolve(timedOut), this.config.sidecar.decisionTimeoutMilliseconds + 1_000);
      }),
    ]);
    clearTimeout(timer);
    if (outcome === timedOut) {
      state.planningSuperseded += 1;
      state.planningAbort.abort();
      return undefined;
    }
    return outcome;
  }

  private async operationDecision(state: PortableTurnState, operation: RepositoryOperation, signal?: AbortSignal): Promise<SidecarDecision> {
    const policyRoute = recommendRoute(state.plan);
    let decision: SidecarDecision;
    if (policyRoute !== undefined) {
      decision = this.policyDecision(state, operation.name, policyRoute.action, policyRoute.reason, state.reasoningSummary.length);
    } else {
      await this.localReady;
      decision = await this.sidecar.inspect({
        userRequest: state.userRequest,
        reasoningSummary: state.reasoningSummary,
        toolName: operation.name,
        toolArguments: operation.arguments,
        frontierOperations: state.operations - 1,
      }, signal);
    }
    state.sidecarRuns.push(decision);
    return decision;
  }

  private policyDecision(
    state: PortableTurnState,
    toolName: string,
    action: "allow" | "takeover",
    reason: string,
    reasoningCharsObserved: number,
  ): SidecarDecision {
    return {
      toolName,
      action,
      reason,
      objective: `Answer this repository request with exact evidence: ${state.userRequest}`,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      durationMs: 0,
      reasoningCharsObserved,
      parseFallback: false,
      timedOut: false,
      source: "deterministic-policy",
    };
  }

  private async runTakeover(state: PortableTurnState, decision: SidecarDecision, signal?: AbortSignal): Promise<WorkerResponse> {
    const blockingStarted = performance.now();
    await this.localReady;
    if (signal?.aborted) throw new Error("Local takeover was cancelled before it started.");
    state.delegationsRemaining -= 1;
    const plan = state.plan;
    const baseObjective = [
      `Original user request: ${state.userRequest}`,
      decision.objective === state.userRequest ? "" : `Local routing focus: ${decision.objective}`,
    ].filter(Boolean).join("\n");
    const constraints = [
      "Read-only investigation only.",
      "Return concise line-addressable evidence for the frontier supervisor.",
      `Sidecar takeover reason: ${decision.reason}`,
    ];
    const priorEvidence = state.reasoningSummary
      ? [`Observable frontier reasoning summary before interruption: ${state.reasoningSummary.slice(-2_000)}`]
      : [];
    const branches = plan.route === "local-fanout" && this.config.worker.maxCommands >= 4
      ? plan.branches.slice(0, 2)
      : [{
          id: "combined",
          label: `${plan.taskKind} evidence`,
          objective: plan.branches.map((branch) => branch.objective).join(" "),
          obligationIds: plan.obligations.map((obligation) => obligation.id),
        }];
    const operationsPerWorker = branches.length === 1
      ? this.config.worker.maxCommands
      : Math.max(2, Math.floor(this.config.worker.maxCommands / branches.length));
    const bytesPerWorker = branches.length === 1
      ? this.config.worker.commandOutputBytes
      : Math.max(3_072, Math.floor(this.config.worker.commandOutputBytes / branches.length));
    const charsPerWorker = branches.length === 1
      ? this.config.worker.maxResultChars
      : Math.max(1_500, Math.floor(this.config.worker.maxResultChars / branches.length));

    const results = await Promise.all(branches.map((branch) => this.worker.run({
      objective: [baseObjective, `Assigned evidence branch (${branch.label}): ${branch.objective}`].join("\n"),
      constraints,
      evidence: priorEvidence,
      maxCommands: operationsPerWorker,
      commandOutputBytes: bytesPerWorker,
      maxResultChars: charsPerWorker,
      obligations: plan.obligations.filter((obligation) => branch.obligationIds.includes(obligation.id)),
      explorationMode: "fast",
    }, signal)));
    state.localRuns.push(...results);

    let result = results.length === 1
      ? { ...results[0]!, coverage: assessCoverage(plan.obligations, results[0]!.evidenceLedger) }
      : await this.mergeWorkerResults(state, baseObjective, branches, results);
    result = await this.repairCoverage(state, result, signal);
    state.takeoverCompleted = true;
    state.localBlockingMs += Math.round(performance.now() - blockingStarted);
    return result;
  }

  private async mergeWorkerResults(
    state: PortableTurnState,
    objective: string,
    branches: EvidencePlan["branches"],
    results: WorkerResponse[],
  ): Promise<WorkerResponse> {
    const perWorkerChars = Math.max(500, Math.floor(this.config.worker.maxResultChars / results.length));
    const summary = results.map((entry, index) => [
      `LOCAL WORKER ${index + 1} (${branches[index]?.label ?? "evidence branch"})`,
      entry.summary.slice(0, perWorkerChars),
    ].join("\n")).join("\n\n");
    const localUsage = results.reduce((total, entry) => ({
      input: total.input + entry.localUsage.input,
      output: total.output + entry.localUsage.output,
      cacheRead: total.cacheRead + entry.localUsage.cacheRead,
      cacheWrite: total.cacheWrite + entry.localUsage.cacheWrite,
      total: total.total + entry.localUsage.total,
    }), { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 });
    const evidenceLedger = mergeEvidenceClaims(...results.map((entry) => entry.evidenceLedger));
    const coverage = assessCoverage(state.plan.obligations, evidenceLedger);
    const artifactId = await this.artifacts.write({
      type: "portable-parallel-local-takeover",
      objective,
      taskKind: state.plan.taskKind,
      branches,
      obligations: state.plan.obligations,
      childArtifactIds: results.map((entry) => entry.artifactId),
      localUsage,
      evidenceLedger,
      coverage,
    });
    return {
      status: results.some((entry) => entry.status === "timed_out") ? "timed_out" : results.some((entry) => entry.status === "failed") ? "failed" : "completed",
      summary: summary.slice(0, this.config.worker.maxResultChars),
      artifactId,
      commandsRun: results.reduce((total, entry) => total + entry.commandsRun, 0),
      localUsage,
      resultTruncated: results.some((entry) => entry.resultTruncated) || summary.length > this.config.worker.maxResultChars,
      evidenceLedger,
      coverage,
      durationMs: Math.max(...results.map((entry) => entry.durationMs)),
      kind: "merged",
    };
  }

  private async repairCoverage(state: PortableTurnState, result: WorkerResponse, signal?: AbortSignal): Promise<WorkerResponse> {
    if (result.coverage.missing.length === 0) return result;
    const query = buildCoverageRepairQuery(state.plan.obligations, result.coverage.missing);
    if (query === undefined) return result;
    const started = performance.now();
    const operation: RepositoryOperation = { name: "search_project", arguments: { query } };
    const literal = await executeRepositoryOperation({ cwd: this.config.cwd, maxOutputBytes: this.config.worker.commandOutputBytes }, operation, signal);
    const repairLedger = await evidenceClaimsFromText(this.config.cwd, literal.text, state.plan.obligations, "follow-up");
    const evidenceLedger = mergeEvidenceClaims(result.evidenceLedger, repairLedger);
    const coverage = assessCoverage(state.plan.obligations, evidenceLedger);
    const repairArtifactId = await this.artifacts.write({
      type: "portable-literal-coverage-repair",
      missingBefore: result.coverage.missing,
      operation,
      output: literal.text,
      evidenceLedger: repairLedger,
      coverage,
    });
    const repairResponse: WorkerResponse = {
      status: "completed",
      summary: `Deterministic coverage repair searched the missing obligations: ${result.coverage.missing.join(", ")}.`,
      artifactId: repairArtifactId,
      commandsRun: 1,
      localUsage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      resultTruncated: false,
      evidenceLedger: repairLedger,
      coverage,
      durationMs: Math.round(performance.now() - started),
      kind: "literal-coverage-repair",
    };
    state.localRuns.push(repairResponse);
    const artifactId = await this.artifacts.write({
      type: "portable-coverage-repaired-takeover",
      childArtifactIds: [result.artifactId, repairArtifactId],
      evidenceLedger,
      coverage,
    });
    return {
      ...result,
      artifactId,
      commandsRun: result.commandsRun + 1,
      evidenceLedger,
      coverage,
      durationMs: result.durationMs + repairResponse.durationMs,
    };
  }

  private async runFollowUp(state: PortableTurnState, operation: RepositoryOperation, signal?: AbortSignal): Promise<WorkerResponse> {
    const started = performance.now();
    state.followUpsRemaining -= 1;
    state.literalFollowUps += 1;
    const literal = await executeRepositoryOperation({ cwd: this.config.cwd, maxOutputBytes: this.config.worker.commandOutputBytes }, operation, signal);
    const evidenceLedger = await evidenceClaimsFromText(this.config.cwd, literal.text, state.plan.obligations, "follow-up");
    const coverage = assessCoverage(state.plan.obligations, evidenceLedger);
    const artifactId = await this.artifacts.write({
      type: "portable-literal-frontier-follow-up",
      userRequest: state.userRequest,
      operation,
      evidenceLedger,
      coverage,
      output: literal.text,
    });
    const summary = [
      "The frontier's exact guarded follow-up operation was executed without reinterpretation.",
      literal.text.slice(0, Math.max(800, Math.floor(this.config.worker.maxResultChars * 0.55))),
    ].join("\n\n").slice(0, this.config.worker.maxResultChars);
    const response: WorkerResponse = {
      status: "completed",
      summary,
      artifactId,
      commandsRun: 1,
      localUsage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      resultTruncated: summary.length >= this.config.worker.maxResultChars,
      evidenceLedger,
      coverage,
      durationMs: Math.round(performance.now() - started),
      kind: "literal-follow-up",
    };
    state.localRuns.push(response);
    state.localBlockingMs += response.durationMs;
    return response;
  }

  private formatWorkerResult(state: PortableTurnState, result: WorkerResponse, prefix: string): string {
    return [
      prefix,
      `status: ${result.status}`,
      `artifact_id: ${result.artifactId}`,
      `operations_run: ${result.commandsRun}`,
      `local_tokens: ${result.localUsage.total}`,
      `verified_evidence: ${result.evidenceLedger.filter((claim) => claim.verified).length}`,
      `coverage: ${(result.coverage.ratio * 100).toFixed(0)}%${result.coverage.missing.length > 0 ? `; missing ${result.coverage.missing.join(", ")}` : ""}`,
      "",
      "REQUIRED COVERAGE CHECKLIST",
      formatCoverageChecklist(state.plan.obligations, result.evidenceLedger),
      "",
      result.summary.slice(0, Math.max(900, Math.floor(this.config.worker.maxResultChars * 0.6))),
      ...(result.evidenceLedger.some((claim) => claim.verified)
        ? ["", "OBLIGATION-BALANCED VERIFIED EVIDENCE", formatEvidenceLedger(
            result.evidenceLedger,
            Math.max(1_100, Math.floor(this.config.worker.maxResultChars * 0.7)),
            state.plan.obligations,
          )]
        : []),
    ].join("\n");
  }
}
