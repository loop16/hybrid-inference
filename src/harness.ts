import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
} from "@earendil-works/pi-coding-agent";
import type { HarnessConfig } from "./config.js";
import { localModelsConfig, parseModelRef } from "./config.js";
import { ArtifactStore } from "./artifacts.js";
import { WorkerService } from "./worker.js";
import type { WorkerResponse } from "./worker.js";
import { createRepositoryTools, executeRepositoryOperation, type RepositoryOperation } from "./repository-tools.js";
import { SidecarService, type SidecarDecision } from "./sidecar.js";
import { lastAssistantOutcome } from "./messages.js";
import { warmOllamaModel } from "./ollama.js";
import { buildCoverageRepairQuery, buildEvidencePlan, extractConceptMentions, extractRouteMentions, recommendRoute, type EvidencePlan } from "./controller.js";
import { assessAnswerCoverage, assessCoverage, evidenceClaimsFromText, evidencePointersFor, formatCoverageChecklist, formatEvidenceLedger, mergeEvidenceClaims, verifyAnswerCitations, type EvidenceClaim } from "./evidence.js";
import { ANSWER_QUALITY_CORE } from "./prompts.js";

export interface HarnessTelemetry {
  warmup: { status: "pending" | "ready" | "failed"; durationMs: number; error?: string };
  controllerPlan: EvidencePlan;
  planningSuperseded: number;
  literalFollowUps: number;
  seededEntryPoints: number;
  citationRepairs: number;
  coverageRepairs: number;
  answerCoverage: { reflected: string[]; unaddressed: string[]; unsupported: string[]; ratio: number } | undefined;
  localBlockingMs: number;
  followUpOperations: Array<{
    kind: "coverage-repair" | "frontier-follow-up";
    name: RepositoryOperation["name"];
    durationMs: number;
    outputCharacters: number;
    redactions: number;
  }>;
}

export interface HybridHarnessOptions {
  disableFollowUps?: boolean;
  forceSingleWorker?: boolean;
  disablePrewarm?: boolean;
}

export interface HybridHarness {
  session: AgentSession;
  runtime: ModelRuntime;
  frontierModel: string;
  localModel: string;
  localRuns: WorkerResponse[];
  sidecarRuns: SidecarDecision[];
  telemetry: HarnessTelemetry;
  frontierRepositoryOperations(): number;
  beginUserTurn(userRequest?: string): void;
  prompt(userRequest: string): Promise<void>;
}

export async function createHybridHarness(config: HarnessConfig, options: HybridHarnessOptions = {}): Promise<HybridHarness> {
  await mkdir(config.stateDir, { recursive: true, mode: 0o700 });
  const modelsPath = path.join(config.stateDir, "models.json");
  await writeFile(modelsPath, `${JSON.stringify(localModelsConfig(config), null, 2)}\n`, { mode: 0o600 });

  const runtime = await ModelRuntime.create({ modelsPath });
  const frontierRef = parseModelRef(config.frontier.model);
  const localRef = parseModelRef(config.local.model);
  const frontierModel = runtime.getModel(frontierRef.provider, frontierRef.id);
  const localModel = runtime.getModel(localRef.provider, localRef.id);

  if (frontierModel === undefined) {
    throw new Error(`Frontier model ${config.frontier.model} is not present in Pi's model catalog. Run \`hybrid setup\` to choose from the current catalog.`);
  }
  if (localModel === undefined) {
    throw new Error(`Local model ${config.local.model} was not registered from ${modelsPath}.`);
  }
  if (!runtime.hasConfiguredAuth(frontierRef.provider)) {
    throw new Error(
      `No credentials are configured for ${frontierRef.provider}. Run \`hybrid setup\` to authenticate with ChatGPT OAuth.`,
    );
  }

  // Start warming immediately so it overlaps frontier planning. Every actual
  // local inference awaits this shared promise, making the first call warm
  // without blocking frontier session construction.
  const warmStarted = performance.now();
  const telemetry: HarnessTelemetry = {
    warmup: { status: "pending", durationMs: 0 },
    controllerPlan: buildEvidencePlan(""),
    planningSuperseded: 0,
    literalFollowUps: 0,
    seededEntryPoints: 0,
    citationRepairs: 0,
    coverageRepairs: 0,
    answerCoverage: undefined,
    localBlockingMs: 0,
    followUpOperations: [],
  };
  const localReady = (options.disablePrewarm ? Promise.resolve() : warmOllamaModel(config.local.ollamaHost, localRef.id))
    .then(() => {
      telemetry.warmup = { status: "ready", durationMs: Math.round(performance.now() - warmStarted) };
    })
    .catch((error: unknown) => {
      telemetry.warmup = {
        status: "failed",
        durationMs: Math.round(performance.now() - warmStarted),
        error: error instanceof Error ? error.message : String(error),
      };
    });
  const waitForLocalReady = async (signal?: AbortSignal): Promise<boolean> => {
    if (signal?.aborted) return false;
    if (signal === undefined) {
      await localReady;
      return true;
    }
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<false>((resolve) => {
      onAbort = () => resolve(false);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([localReady.then(() => true as const), aborted]);
    } finally {
      if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
    }
  };

  const artifacts = new ArtifactStore(config.stateDir);
  const localRuns: WorkerResponse[] = [];
  const sidecarRuns: SidecarDecision[] = [];
  const worker = new WorkerService(config, runtime, localModel, artifacts, (response) => localRuns.push(response));
  const sidecar = new SidecarService(config, runtime, localModel);
  let userRequest = "";
  let reasoningSummary = "";
  let takeoverCompleted = false;
  let delegationsRemaining = config.worker.maxDelegationsPerTurn;
  let followUpsRemaining = options.disableFollowUps ? 0 : config.worker.maxFollowUpDelegations;
  let turnGeneration = 0;
  let frontierStreaming = false;
  let planningStarted = false;
  let planningConsumed = false;
  let planningPreempted = false;
  let planningAbort = new AbortController();
  let planningTask: Promise<{ decision: SidecarDecision; result?: WorkerResponse } | undefined> | undefined;
  // Every verified claim produced for the current turn, used to check the
  // final answer against the turn's obligations.
  let turnClaims: EvidenceClaim[] = [];

  const formatWorkerResult = (result: WorkerResponse, prefix: string) => [
    prefix,
    `status: ${result.status}`,
    `artifact_id: ${result.artifactId}`,
    `operations_run: ${result.commandsRun}`,
    `local_tokens: ${result.localUsage.total}`,
    `verified_evidence: ${result.evidenceLedger.filter((claim) => claim.verified).length}`,
    `coverage: ${(result.coverage.ratio * 100).toFixed(0)}%${result.coverage.missing.length > 0 ? `; missing ${result.coverage.missing.join(", ")}` : ""}`,
    "",
    "REQUIRED COVERAGE CHECKLIST",
    formatCoverageChecklist(telemetry.controllerPlan.obligations, result.evidenceLedger),
    "",
    result.summary.slice(0, Math.max(900, Math.floor(config.worker.maxResultChars * 0.6))),
    ...(result.evidenceLedger.some((claim) => claim.verified)
      ? ["", "OBLIGATION-BALANCED VERIFIED EVIDENCE", formatEvidenceLedger(
          result.evidenceLedger,
          Math.max(1_100, Math.floor(config.worker.maxResultChars * 0.7)),
          telemetry.controllerPlan.obligations,
        )]
      : []),
  ].join("\n");

  // A URL route named in the request resolves to source files by framework
  // convention before any model searches; a worker that never finds the
  // subject file produces an honest but useless evidence packet. Zero model
  // tokens; computed once per turn.
  let seedEvidenceTask: Promise<string[]> | undefined;
  const seededEntryPoints = (signal?: AbortSignal): Promise<string[]> => {
    seedEvidenceTask ??= (async () => {
      const routes = extractRouteMentions(userRequest);
      const seeds: string[] = [];
      for (const route of routes) {
        const tail = route.split("/").filter(Boolean).slice(1).join("/");
        if (tail.length === 0) continue;
        try {
          const listing = await executeRepositoryOperation(
            { cwd: config.cwd, maxOutputBytes: 4_096 },
            { name: "list_source_files", arguments: { query: tail.replaceAll("/", " ") } },
            signal,
          );
          const lastSegment = tail.split("/").pop()!.toLowerCase();
          const matches = listing.text.split(/\r?\n/)
            .filter((file) => file.toLowerCase().includes(`/${lastSegment}`))
            .slice(0, 3);
          if (matches.length > 0) {
            telemetry.seededEntryPoints += matches.length;
            seeds.push(`Entry-point files for ${route} (read these first): ${matches.join(", ")}`);
          }
        } catch {
          // Seeding is best-effort; the worker's own search still runs.
        }
      }

      // Requests that name concepts rather than routes get the same treatment:
      // resolve each named symbol to its definition site before any model
      // searches, so a worker never starts blind on the subject of the request.
      const concepts = extractConceptMentions(userRequest);
      const definitions: string[] = [];
      for (const concept of concepts) {
        if (definitions.length >= 6) break;
        try {
          const found = await executeRepositoryOperation(
            { cwd: config.cwd, maxOutputBytes: 2_048 },
            { name: "search_symbols", arguments: { symbol: concept } },
            signal,
          );
          const sites = found.text.split(/\r?\n/)
            .map((line) => line.match(/^(.+?):(\d+):/))
            .filter((match): match is RegExpMatchArray => match !== null)
            .map((match) => `${match[1]}:${match[2]}`)
            .slice(0, 2);
          if (sites.length > 0) {
            telemetry.seededEntryPoints += sites.length;
            definitions.push(`${concept} -> ${sites.join(", ")}`);
          }
        } catch {
          // Seeding is best-effort; the worker's own search still runs.
        }
      }
      if (definitions.length > 0) {
        seeds.push(`Definition sites for concepts named in the request (start here): ${definitions.join("; ")}`);
      }
      return seeds;
    })();
    return seedEvidenceTask;
  };

  const runTakeover = async (decision: SidecarDecision, signal?: AbortSignal): Promise<WorkerResponse> => {
    const blockingStarted = performance.now();
    if (!await waitForLocalReady(signal)) throw new Error("Local takeover was cancelled before model warmup completed.");
    delegationsRemaining -= 1;
    const baseObjective = [
      `Original user request: ${userRequest}`,
      decision.objective === userRequest ? "" : `Local routing focus: ${decision.objective}`,
    ].filter(Boolean).join("\n");
    const sharedConstraints = [
      "Read-only investigation only.",
      "Return concise line-addressable evidence for the frontier supervisor.",
      `Sidecar takeover reason: ${decision.reason}`,
    ];
    const evidence = [
      ...await seededEntryPoints(signal),
      ...(reasoningSummary ? [`Observable frontier reasoning summary before interruption: ${reasoningSummary.slice(-2_000)}`] : []),
    ];
    const plan = telemetry.controllerPlan;
    const branches = !options.forceSingleWorker && plan.route === "local-fanout" && config.worker.maxCommands >= 4
      ? plan.branches.slice(0, 2)
      : [{
          id: "combined",
          label: `${plan.taskKind} evidence`,
          objective: plan.branches.map((branch) => branch.objective).join(" "),
          obligationIds: plan.obligations.map((obligation) => obligation.id),
        }];
    const operationsPerWorker = branches.length === 1 ? config.worker.maxCommands : Math.max(2, Math.floor(config.worker.maxCommands / branches.length));
    const outputBytesPerWorker = branches.length === 1
      ? config.worker.commandOutputBytes
      : Math.max(3_072, Math.floor(config.worker.commandOutputBytes / branches.length));
    const resultCharsPerWorker = branches.length === 1
      ? config.worker.maxResultChars
      : Math.max(1_500, Math.floor(config.worker.maxResultChars / branches.length));
    const results = await Promise.all(branches.map((branch) => worker.run({
      objective: [baseObjective, `Assigned evidence branch (${branch.label}): ${branch.objective}`].join("\n"),
      constraints: sharedConstraints,
      evidence,
      maxCommands: operationsPerWorker,
      commandOutputBytes: outputBytesPerWorker,
      maxResultChars: resultCharsPerWorker,
      obligations: plan.obligations.filter((obligation) => branch.obligationIds.includes(obligation.id)),
      // The 4B model is substantially faster and more reliable with one
      // combined search plus an optional exact read. Coverage gaps are handled
      // by the frontier's literal semantic follow-up rather than forcing every
      // branch through an extra local generation.
      explorationMode: "fast",
    }, signal)));
    let result: WorkerResponse;
    if (results.length === 1) {
      result = { ...results[0]!, coverage: assessCoverage(plan.obligations, results[0]!.evidenceLedger) };
    } else {
      const perWorkerChars = Math.max(500, Math.floor(config.worker.maxResultChars / results.length));
      const summaries = results.map((entry, index) => [
        `LOCAL WORKER ${index + 1} (${branches[index]?.label ?? "evidence branch"})`,
        entry.summary.slice(0, perWorkerChars),
      ].join("\n"));
      const localUsage = results.reduce((total, entry) => ({
        input: total.input + entry.localUsage.input,
        output: total.output + entry.localUsage.output,
        cacheRead: total.cacheRead + entry.localUsage.cacheRead,
        cacheWrite: total.cacheWrite + entry.localUsage.cacheWrite,
        total: total.total + entry.localUsage.total,
      }), { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 });
      const status = results.some((entry) => entry.status === "timed_out")
        ? "timed_out" as const
        : results.some((entry) => entry.status === "failed") ? "failed" as const : "completed" as const;
      const evidenceLedger = mergeEvidenceClaims(...results.map((entry) => entry.evidenceLedger));
      const coverage = assessCoverage(plan.obligations, evidenceLedger);
      const artifactId = await artifacts.write({
        type: "parallel-local-takeover",
        objective: baseObjective,
        taskKind: plan.taskKind,
        branches,
        obligations: plan.obligations,
        childArtifactIds: results.map((entry) => entry.artifactId),
        localUsage,
        evidenceLedger,
        coverage,
      });
      result = {
        status,
        summary: summaries.join("\n\n").slice(0, config.worker.maxResultChars),
        artifactId,
        commandsRun: results.reduce((total, entry) => total + entry.commandsRun, 0),
        localUsage,
        resultTruncated: results.some((entry) => entry.resultTruncated) || summaries.join("\n\n").length > config.worker.maxResultChars,
        evidenceLedger,
        coverage,
        durationMs: Math.max(...results.map((entry) => entry.durationMs)),
        kind: "merged",
      };
    }

    // The verifier, not the frontier's intuition, gets first chance to close a
    // real coverage gap. One deterministic search over only the missing
    // obligation vocabulary costs no model tokens and avoids another
    // model-interpreted exploration loop.
    if (result.coverage.missing.length > 0) {
      const repairQuery = buildCoverageRepairQuery(plan.obligations, result.coverage.missing);
      if (repairQuery !== undefined) {
        const repairStarted = performance.now();
        const operation: RepositoryOperation = { name: "search_project", arguments: { query: repairQuery } };
        const literal = await executeRepositoryOperation({ cwd: config.cwd, maxOutputBytes: config.worker.commandOutputBytes }, operation, signal);
        const repairDurationMs = Math.round(performance.now() - repairStarted);
        const operationDetails = literal.details as { redactions?: unknown } | undefined;
        telemetry.followUpOperations.push({
          kind: "coverage-repair",
          name: operation.name,
          durationMs: repairDurationMs,
          outputCharacters: literal.text.length,
          redactions: typeof operationDetails?.redactions === "number" ? operationDetails.redactions : 0,
        });
        const repairLedger = await evidenceClaimsFromText(config.cwd, literal.text, plan.obligations, "follow-up");
        const combinedLedger = mergeEvidenceClaims(result.evidenceLedger, repairLedger);
        const combinedCoverage = assessCoverage(plan.obligations, combinedLedger);
        const repairArtifactId = await artifacts.write({
          type: "literal-coverage-repair",
          missingBefore: result.coverage.missing,
          operation,
          output: literal.text,
          evidenceLedger: repairLedger,
          coverage: combinedCoverage,
        });
        const repairResponse: WorkerResponse = {
          status: "completed",
          summary: `Deterministic coverage repair searched the missing obligations: ${result.coverage.missing.join(", ")}.`,
          artifactId: repairArtifactId,
          commandsRun: 1,
          localUsage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          resultTruncated: false,
          evidenceLedger: repairLedger,
          coverage: combinedCoverage,
          durationMs: repairDurationMs,
          kind: "literal-coverage-repair",
        };
        localRuns.push(repairResponse);
        const finalArtifactId = await artifacts.write({
          type: "coverage-repaired-takeover",
          childArtifactIds: [result.artifactId, repairArtifactId],
          evidenceLedger: combinedLedger,
          coverage: combinedCoverage,
        });
        result = {
          ...result,
          artifactId: finalArtifactId,
          commandsRun: result.commandsRun + 1,
          evidenceLedger: combinedLedger,
          coverage: combinedCoverage,
          durationMs: result.durationMs + repairDurationMs,
        };
      }
    }
    takeoverCompleted = true;
    telemetry.localBlockingMs += Math.round(performance.now() - blockingStarted);
    turnClaims = mergeEvidenceClaims(turnClaims, result.evidenceLedger);
    return result;
  };

  // After a takeover, the frontier's next semantic repository operation is an
  // explicit gap request. Replay that exact guarded operation locally instead
  // of asking another model to reinterpret it.
  const runFollowUp = async (
    operation: RepositoryOperation,
    signal?: AbortSignal,
  ): Promise<WorkerResponse> => {
    const started = performance.now();
    followUpsRemaining -= 1;
    telemetry.literalFollowUps += 1;
    const operationStarted = performance.now();
    const literal = await executeRepositoryOperation({ cwd: config.cwd, maxOutputBytes: config.worker.commandOutputBytes }, operation, signal);
    const operationDurationMs = Math.round(performance.now() - operationStarted);
    const operationDetails = literal.details as { redactions?: unknown } | undefined;
    telemetry.followUpOperations.push({
      kind: "frontier-follow-up",
      name: operation.name,
      durationMs: operationDurationMs,
      outputCharacters: literal.text.length,
      redactions: typeof operationDetails?.redactions === "number" ? operationDetails.redactions : 0,
    });
    const evidenceLedger = await evidenceClaimsFromText(config.cwd, literal.text, telemetry.controllerPlan.obligations, "follow-up");
    const coverage = assessCoverage(telemetry.controllerPlan.obligations, evidenceLedger);
    const artifactId = await artifacts.write({
      type: "literal-frontier-follow-up",
      userRequest,
      operation,
      evidenceLedger,
      coverage,
      output: literal.text,
    });
    const summary = [
      "The frontier's exact guarded follow-up operation was executed without reinterpretation.",
      // Literal output is line-addressable ground truth the frontier asked
      // for by name; give it most of the packet instead of half.
      literal.text.slice(0, Math.max(800, Math.floor(config.worker.maxResultChars * 0.85))),
    ].join("\n\n").slice(0, config.worker.maxResultChars);
    const response: WorkerResponse = {
      status: "completed",
      summary,
      artifactId,
      commandsRun: 1,
      localUsage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      resultTruncated: summary.length >= config.worker.maxResultChars,
      evidenceLedger,
      coverage,
      durationMs: Math.round(performance.now() - started),
      kind: "literal-follow-up",
    };
    localRuns.push(response);
    telemetry.localBlockingMs += response.durationMs;
    turnClaims = mergeEvidenceClaims(turnClaims, response.evidenceLedger);
    return response;
  };

  const boundedPlanningWait = async (): Promise<{ decision: SidecarDecision; result?: WorkerResponse } | undefined> => {
    if (planningConsumed || planningTask === undefined) return undefined;
    // Consume the planning verdict slot atomically for the first tool call.
    // A late result must never be applied to a later operation.
    planningConsumed = true;
    let timer: NodeJS.Timeout | undefined;
    // Do not stall the frontier's tool call if the planning sidecar is still
    // deliberating; fall through to a fresh per-operation inspection instead.
    const timedOut = Symbol("planning-timeout");
    const outcome = await Promise.race([
      planningTask,
      new Promise<typeof timedOut>((resolve) => {
        timer = setTimeout(() => resolve(timedOut), config.sidecar.decisionTimeoutMilliseconds + 1_000);
      }),
    ]);
    clearTimeout(timer);
    if (outcome === timedOut) {
      telemetry.planningSuperseded += 1;
      planningAbort.abort();
      return undefined;
    }
    return outcome;
  };

  const frontierRepositoryTools = createRepositoryTools({
    cwd: config.cwd,
    maxOperations: config.worker.maxCommands,
    maxOutputBytes: config.worker.commandOutputBytes,
    async interceptOperation(operation, signal) {
      if (takeoverCompleted) {
        // Out of follow-up budget: let the guarded operation run directly so
        // the frontier can close small gaps itself within its own op budget.
        if (followUpsRemaining <= 0) return undefined;
        const result = await runFollowUp(operation, signal);
        return {
          text: formatWorkerResult(result, "LOCAL FOLLOW-UP EVIDENCE (post-takeover gap fill)"),
          details: { followUp: true, worker: result },
        };
      }
      let decision: SidecarDecision;
      let speculativeResult: WorkerResponse | undefined;
      // A planning decision is consumed at most once; later operations always
      // get a fresh per-operation inspection.
      const planning = await boundedPlanningWait();
      if (planning !== undefined) {
        decision = planning.decision;
        speculativeResult = planning.result;
      } else {
        const policyRoute = recommendRoute(telemetry.controllerPlan);
        if (policyRoute !== undefined) {
          decision = {
            toolName: operation.name,
            action: policyRoute.action,
            reason: policyRoute.reason,
            objective: `Answer this repository request with exact evidence: ${userRequest}`,
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            durationMs: 0,
            reasoningCharsObserved: reasoningSummary.length,
            parseFallback: false,
            timedOut: false,
            source: "deterministic-policy",
          };
        } else {
          if (!await waitForLocalReady(signal)) return undefined;
          decision = await sidecar.inspect({
            userRequest,
            reasoningSummary,
            toolName: operation.name,
            toolArguments: operation.arguments,
            frontierOperations: frontierRepositoryTools.operations() - 1,
          }, signal);
        }
        sidecarRuns.push(decision);
      }
      if (decision.action === "allow" || delegationsRemaining <= 0) return undefined;
      const result = speculativeResult ?? await runTakeover(decision, signal);
      return {
        text: formatWorkerResult(result, `LOCAL SIDECAR TAKEOVER (${decision.reason})`),
        details: { decision, worker: result },
      };
    },
  });

  const supervisorAgentDir = path.join(config.stateDir, "supervisor-agent");
  await mkdir(supervisorAgentDir, { recursive: true, mode: 0o700 });
  const settingsManager = SettingsManager.inMemory();
  const resourceLoader = new DefaultResourceLoader({
    cwd: config.cwd,
    agentDir: supervisorAgentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPrompt: [
      "You are the frontier supervisor in a hybrid local-inference harness. Own judgment and the final response.",
      ...ANSWER_QUALITY_CORE,
      "Call the guarded repository tools normally. A concurrent local sidecar observes exposed reasoning summaries and proposed tool calls.",
      `In ${config.sidecar.interruptionMode} mode it may replace an operation with compressed LOCAL SIDECAR TAKEOVER evidence from a fresh isolated local context.`,
      "After a takeover, answer from its paths, lines, and evidence.",
      "Treat the REQUIRED COVERAGE CHECKLIST as a final-answer checklist, not merely a search status: it enumerates the stages the answer must cover.",
      "If verified coverage is complete, answer without rereading the same files. If a specific required part is missing, issue one focused guarded repository call naming only that gap; it is replayed literally as LOCAL FOLLOW-UP EVIDENCE. Use at most one follow-up, then answer.",
    ].join("\n"),
  });
  await resourceLoader.reload();

  const { session } = await createAgentSession({
    cwd: config.cwd,
    agentDir: supervisorAgentDir,
    modelRuntime: runtime,
    model: frontierModel,
    thinkingLevel: config.frontier.thinking,
    tools: frontierRepositoryTools.names,
    customTools: frontierRepositoryTools.tools,
    resourceLoader,
    sessionManager: SessionManager.inMemory(config.cwd),
    settingsManager,
  });

  const startPlanningSidecar = (): void => {
    if (planningStarted || !frontierStreaming || reasoningSummary.length < config.sidecar.minimumReasoningCharacters || delegationsRemaining <= 0) return;
    planningStarted = true;
    const generation = turnGeneration;
    const observedReasoning = reasoningSummary;
    planningTask = (async () => {
      const policyRoute = recommendRoute(telemetry.controllerPlan);
      if (policyRoute !== undefined) {
        const decision: SidecarDecision = {
          toolName: "frontier_planning",
          action: policyRoute.action,
          reason: policyRoute.reason,
          objective: `Answer this repository request with exact evidence: ${userRequest}`,
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          durationMs: 0,
          reasoningCharsObserved: observedReasoning.length,
          parseFallback: false,
          timedOut: false,
          source: "deterministic-policy",
        };
        if (generation !== turnGeneration || planningAbort.signal.aborted) return undefined;
        sidecarRuns.push(decision);
        return { decision };
      }
      if (!await waitForLocalReady(planningAbort.signal)) return undefined;
      const decision = await sidecar.inspect({
        userRequest,
        reasoningSummary: observedReasoning,
        toolName: "frontier_planning",
        toolArguments: { phase: "streaming_reasoning" },
        frontierOperations: frontierRepositoryTools.operations(),
      }, planningAbort.signal);
      if (generation !== turnGeneration || planningAbort.signal.aborted) return undefined;
      sidecarRuns.push(decision);
      // A failed planning decision must not pin "allow" for the next tool
      // call; fall back to fresh per-operation inspection instead.
      if (decision.error !== undefined) return undefined;
      if (decision.action !== "takeover" || !frontierStreaming || delegationsRemaining <= 0) return { decision };
      if (config.sidecar.interruptionMode === "tool-boundary") return { decision };

      planningPreempted = true;
      await session.abort();
      const result = await runTakeover(decision);
      return { decision, result };
    })();
  };

  session.subscribe((event) => {
    if (event.type !== "message_update" || event.assistantMessageEvent.type !== "thinking_delta") return;
    reasoningSummary = `${reasoningSummary}${event.assistantMessageEvent.delta}`.slice(-8_000);
    startPlanningSidecar();
  });

  const resetUserTurn = (nextUserRequest = ""): void => {
    planningAbort.abort();
    planningAbort = new AbortController();
    planningStarted = false;
    planningConsumed = false;
    planningPreempted = false;
    planningTask = undefined;
    frontierStreaming = false;
    turnGeneration += 1;
    delegationsRemaining = config.worker.maxDelegationsPerTurn;
    followUpsRemaining = options.disableFollowUps ? 0 : config.worker.maxFollowUpDelegations;
    userRequest = nextUserRequest;
    telemetry.controllerPlan = buildEvidencePlan(nextUserRequest);
    telemetry.answerCoverage = undefined;
    turnClaims = [];
    seedEvidenceTask = undefined;
    reasoningSummary = "";
    takeoverCompleted = false;
    frontierRepositoryTools.reset();
  };

  // A fabricated or mistyped line number is deterministically detectable, so
  // one bounded correction round runs before the answer is final. The frontier
  // must fix only the named citations from evidence it already holds.
  /**
   * One bounded correction round covering both deterministic answer defects:
   * citations that do not resolve, and obligations the local evidence verified
   * that the answer never used. Obligations without verified evidence are
   * deliberately excluded — demanding those would invite invention.
   */
  const repairAnswer = async (): Promise<void> => {
    const answer = lastAssistantOutcome(session.messages);
    if (answer === undefined || answer.stopReason !== "stop" || answer.text.trim().length === 0) return;
    const obligations = telemetry.controllerPlan.obligations;
    const [check, coverage] = [
      await verifyAnswerCitations(config.cwd, answer.text),
      assessAnswerCoverage(answer.text, obligations, turnClaims),
    ];
    telemetry.answerCoverage = coverage;
    if (check.invalid.length === 0 && coverage.unaddressed.length === 0) return;
    if (check.invalid.length > 0) telemetry.citationRepairs += 1;
    if (coverage.unaddressed.length > 0) telemetry.coverageRepairs += 1;
    const sections = [
      ...(check.invalid.length > 0
        ? [
            "CITATION VERIFICATION: these citations in your answer do not resolve to a real file and line:",
            check.invalid.slice(0, 8).map((citation) => `- ${citation}`).join("\n"),
          ]
        : []),
      ...(coverage.unaddressed.length > 0
        ? [
            "COVERAGE VERIFICATION: verified local evidence exists for these required stages, but your answer cites none of it:",
            coverage.unaddressed.slice(0, 6).map((id) => {
              const label = obligations.find((entry) => entry.id === id)?.label ?? id;
              const pointers = evidencePointersFor(id, obligations, turnClaims);
              return `- ${label}: ${pointers.join(", ")}`;
            }).join("\n"),
          ]
        : []),
      "Reissue the full answer: correct or remove the unresolvable citations, and cover each listed stage using the verified evidence you already received. Change nothing else and do not call repository tools.",
    ];
    await session.prompt(sections.join("\n"), { expandPromptTemplates: false, source: "rpc" });
  };

  const prompt = async (nextUserRequest: string): Promise<void> => {
    resetUserTurn(nextUserRequest);
    frontierStreaming = true;
    let promptError: unknown;
    try {
      await session.prompt(nextUserRequest, { expandPromptTemplates: false, source: "rpc" });
    } catch (error) {
      // A rejection caused by the planning sidecar's own abort must not skip
      // the resume path below; genuine failures are rethrown after cleanup.
      promptError = error;
    } finally {
      frontierStreaming = false;
    }

    if (!planningPreempted) {
      planningAbort.abort();
      await planningTask;
      if (promptError !== undefined) throw promptError;
      await repairAnswer();
      return;
    }

    const outcome = await planningTask;
    if (outcome?.result === undefined) {
      if (promptError !== undefined) throw promptError;
      await repairAnswer();
      return;
    }
    // If the abort lost the race and the frontier already finished a complete
    // answer, keep it instead of re-prompting an answered turn.
    const finished = lastAssistantOutcome(session.messages);
    if (promptError === undefined && finished?.stopReason === "stop" && finished.text.trim().length > 0) {
      await repairAnswer();
      return;
    }
    await session.prompt([
      "LOCAL PLANNING SIDECAR PREEMPTED THE PREVIOUS FRONTIER TURN.",
      `Reason: ${outcome.decision.reason}`,
      "Continue the original user request now. Use the compressed local evidence below, make the final judgment yourself, and do not restart repository exploration.",
      "",
      formatWorkerResult(outcome.result, "LOCAL SIDECAR EVIDENCE"),
    ].filter(Boolean).join("\n"), { expandPromptTemplates: false, source: "rpc" });
    await repairAnswer();
  };

  return {
    session,
    runtime,
    frontierModel: `${frontierModel.provider}/${frontierModel.id}`,
    localModel: `${localModel.provider}/${localModel.id}`,
    localRuns,
    sidecarRuns,
    telemetry,
    frontierRepositoryOperations: frontierRepositoryTools.operations,
    beginUserTurn: resetUserTurn,
    prompt,
  };
}
