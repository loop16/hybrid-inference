import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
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
import { parseModelRef } from "./config.js";
import { createRepositoryTools } from "./repository-tools.js";
import { createHybridHarness } from "./harness.js";
import { lastAssistantText, usageSummary, type UsageSummary } from "./messages.js";
import { assessCoverage, mergeEvidenceClaims } from "./evidence.js";
import { ANSWER_QUALITY_CORE } from "./prompts.js";
import { directCacheKey, readDirectCache, writeDirectCache } from "./direct-cache.js";
import type { TaskKind } from "./controller.js";

export type BenchmarkAblation = "no-followup" | "single-worker" | "cold-start";

interface ModeResult {
  status: "completed" | "failed";
  /** True when this control run was reused from the direct-baseline cache. */
  fromCache?: boolean;
  error: string | null;
  durationMs: number;
  frontierUsage: UsageSummary;
  answer: string;
  directCommands: number;
  localDelegations: number;
  localCommands: number;
  localUsage: UsageSummary;
  sidecarDecisions: number;
  sidecarTakeovers: number;
  reasoningCharsObserved: number;
  sidecarTrace: Array<{
    toolName: string;
    action: "allow" | "takeover";
    reason: string;
    durationMs: number;
    localTokens: number;
    reasoningCharsObserved: number;
    parseFallback: boolean;
    timedOut: boolean;
    error?: string;
    source: "local-model" | "deterministic-policy";
  }>;
  controller: {
    taskKind: TaskKind | "direct";
    route: "direct" | "direct-candidate" | "local-single" | "local-fanout";
    verifiedEvidence: number;
    coverageRatio: number;
    missingObligations: string[];
  };
  stages: {
    warmupMs: number;
    sidecarMs: number;
    localWorkerComputeMs: number;
    localBlockingMs: number;
    literalFollowUpMs: number;
    citationRepairs: number;
    coverageRepairs: number;
    answerCoverage: { reflected: string[]; unaddressed: string[]; unsupported: string[]; ratio: number } | undefined;
    followUpOperations: Array<{
      kind: "coverage-repair" | "frontier-follow-up";
      name: string;
      durationMs: number;
      outputCharacters: number;
      redactions: number;
    }>;
    planningSuperseded: number;
  };
}

interface BenchmarkSample {
  run: number;
  order: ["direct" | "hybrid", "direct" | "hybrid"];
  direct: ModeResult;
  hybrid: ModeResult;
}

export interface BenchmarkReport {
  version: 3;
  id: string;
  createdAt: string;
  cwd: string;
  prompt: string;
  runs: number;
  parallel: boolean;
  ablations: BenchmarkAblation[];
  frontierModel: string;
  frontierThinking: string;
  localModel: string;
  localThinking: string;
  samples: BenchmarkSample[];
  totals: {
    successfulPairs: number;
    failedPairs: number;
    directFrontier: UsageSummary;
    hybridFrontier: UsageSummary;
    hybridLocal: UsageSummary;
    frontierTokensAvoided: number | null;
    frontierTokenReductionPercent: number | null;
    frontierUncachedTokensAvoided: number | null;
    frontierUncachedReductionPercent: number | null;
    directDurationMs: number;
    hybridDurationMs: number;
    sidecarDecisions: number;
    sidecarTakeovers: number;
    reasoningCharsObserved: number;
  };
}

function emptyUsage(): UsageSummary {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
}

function addUsage(target: UsageSummary, value: UsageSummary): void {
  target.input += value.input;
  target.output += value.output;
  target.cacheRead += value.cacheRead;
  target.cacheWrite += value.cacheWrite;
  target.total += value.total;
}

export function answerLooksUsable(answer: string): boolean {
  const trimmed = answer.trim();
  if (trimmed.length === 0) return false;
  const citations = trimmed.match(/(?:^|[\s`(])(?:\.{0,2}\/)?[\w@.-]+(?:\/[\w@.()[\]{}-]+)+:\d+/gm) ?? [];
  if (new Set(citations.map((citation) => citation.trim())).size >= 2) return true;
  const modalFailure = /(?:could(?:n't| not)|can(?:not|'t)|unable to|inaccessible|no reliable|failed before|budget was exhausted before).{0,160}(?:verify|determine|identify|retrieve|provide|cite|access|confirm|exact|line|evidence)/is;
  const evidenceFailure = /(?:available|captured|provided|repository|tool|search)?\s*(?:evidence|inspection|results?).{0,100}(?:did not include|does not include|did not expose|does not expose|omitted|was missing|were missing|lacked).{0,100}(?:requested|verify|confirm|exact|line|citation|configuration|implementation|route|flow|evidence)/is;
  return !modalFailure.test(trimmed) && !evidenceFailure.test(trimmed);
}

export function emptyFrontierResponseError(answer: string): string | null {
  return answer.trim().length === 0 ? "Frontier provider returned no assistant answer." : null;
}

const ABORT_GRACE_SECONDS = 30;

async function promptSession(
  session: AgentSession,
  prompt: string,
  timeoutSeconds: number,
  runPrompt: () => Promise<void> = () => session.prompt(prompt, { expandPromptTemplates: false, source: "rpc" }),
): Promise<{ error: string | null; durationMs: number }> {
  const started = performance.now();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    void session.abort();
  }, timeoutSeconds * 1_000);
  // Provider-level retries can ignore the abort and leave the prompt pending
  // for many minutes; stop waiting after a grace period so one hung request
  // cannot stall the whole benchmark. The mapped promise never rejects, so a
  // late settlement after we give up is harmless.
  let graceTimer: NodeJS.Timeout | undefined;
  const attempt = runPrompt()
    .then(() => ({ error: timedOut ? `Timed out after ${timeoutSeconds} seconds.` : null, durationMs: performance.now() - started }))
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      return { error: timedOut ? `Timed out after ${timeoutSeconds} seconds: ${message}` : message, durationMs: performance.now() - started };
    });
  const gaveUp = new Promise<{ error: string; durationMs: number }>((resolve) => {
    graceTimer = setTimeout(() => resolve({
      error: `Timed out after ${timeoutSeconds} seconds; the session did not settle within the ${ABORT_GRACE_SECONDS}-second abort grace period.`,
      durationMs: performance.now() - started,
    }), (timeoutSeconds + ABORT_GRACE_SECONDS) * 1_000);
  });
  try {
    return await Promise.race([attempt, gaveUp]);
  } finally {
    clearTimeout(timer);
    clearTimeout(graceTimer);
  }
}

async function createDirectSession(config: HarnessConfig): Promise<{ session: AgentSession; commands: () => number }> {
  const runtime = await ModelRuntime.create();
  const frontierRef = parseModelRef(config.frontier.model);
  const frontierModel = runtime.getModel(frontierRef.provider, frontierRef.id);
  if (frontierModel === undefined) throw new Error(`Frontier model ${config.frontier.model} is unavailable.`);
  if (!runtime.hasConfiguredAuth(frontierRef.provider)) throw new Error(`No credentials are configured for ${frontierRef.provider}.`);

  const commandLimit = config.worker.maxCommands;
  const commandOutputBytes = config.worker.commandOutputBytes;
  const repositoryTools = createRepositoryTools({
    cwd: config.cwd,
    maxOperations: commandLimit,
    maxOutputBytes: commandOutputBytes,
  });

  const agentDir = path.join(config.stateDir, "benchmark", "direct-agent");
  await mkdir(agentDir, { recursive: true, mode: 0o700 });
  const settingsManager = SettingsManager.inMemory();
  const resourceLoader = new DefaultResourceLoader({
    cwd: config.cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPrompt: [
      "You are the frontier model in the direct-tool baseline of an A/B benchmark. Do not mention the benchmark unless asked.",
      ...ANSWER_QUALITY_CORE,
      `Use at most ${commandLimit} repository operations with ${commandOutputBytes} bytes of output per operation. Combine related terms and batch file reads; stop as soon as the required evidence is covered.`,
    ].join("\n"),
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd: config.cwd,
    agentDir,
    modelRuntime: runtime,
    model: frontierModel,
    thinkingLevel: config.frontier.thinking,
    tools: repositoryTools.names,
    customTools: repositoryTools.tools,
    resourceLoader,
    sessionManager: SessionManager.inMemory(config.cwd),
    settingsManager,
  });
  return { session, commands: repositoryTools.operations };
}

async function runDirectCached(config: HarnessConfig, prompt: string, useCache: boolean): Promise<ModeResult> {
  if (!useCache) return await runDirect(config, prompt);
  const key = await directCacheKey(config, prompt);
  const stored = await readDirectCache<ModeResult>(config, key);
  // Only successful, usable controls are stored: a failed control is usually a
  // transient provider problem, and caching it would poison every later run.
  if (stored !== undefined) {
    process.stderr.write("  (direct baseline reused from cache)\n");
    return { ...stored, fromCache: true };
  }
  const fresh = await runDirect(config, prompt);
  if (fresh.status === "completed" && answerLooksUsable(fresh.answer)) await writeDirectCache(config, key, fresh);
  return fresh;
}

async function runDirect(config: HarnessConfig, prompt: string): Promise<ModeResult> {
  const direct = await createDirectSession(config);
  try {
    const timing = await promptSession(direct.session, prompt, config.worker.timeoutSeconds * 2);
    const answer = lastAssistantText(direct.session.messages);
    const emptyResponse = timing.error === null ? emptyFrontierResponseError(answer) : null;
    const error = timing.error ?? emptyResponse;
    return {
      status: error === null ? "completed" : "failed",
      error,
      durationMs: Math.round(timing.durationMs),
      frontierUsage: usageSummary(direct.session.messages),
      answer,
      directCommands: direct.commands(),
      localDelegations: 0,
      localCommands: 0,
      localUsage: emptyUsage(),
      sidecarDecisions: 0,
      sidecarTakeovers: 0,
      reasoningCharsObserved: 0,
      sidecarTrace: [],
      controller: { taskKind: "direct", route: "direct", verifiedEvidence: 0, coverageRatio: 0, missingObligations: [] },
      stages: {
        warmupMs: 0,
        sidecarMs: 0,
        localWorkerComputeMs: 0,
        localBlockingMs: 0,
        literalFollowUpMs: 0,
        citationRepairs: 0,
        coverageRepairs: 0,
        answerCoverage: undefined,
        followUpOperations: [],
        planningSuperseded: 0,
      },
    };
  } finally {
    direct.session.dispose();
  }
}

async function runHybrid(config: HarnessConfig, prompt: string, ablations: readonly BenchmarkAblation[] = []): Promise<ModeResult> {
  const hybrid = await createHybridHarness(config, {
    disableFollowUps: ablations.includes("no-followup"),
    forceSingleWorker: ablations.includes("single-worker"),
    disablePrewarm: ablations.includes("cold-start"),
  });
  try {
    // Follow-up delegations and the single citation-repair round run on the
    // critical path after a takeover, so the hybrid wall-clock cap must budget
    // for them on top of the direct cap.
    const timeoutSeconds = config.worker.timeoutSeconds * 2
      + config.worker.maxFollowUpDelegations * Math.ceil(config.worker.timeoutSeconds / 2)
      + Math.ceil(config.worker.timeoutSeconds / 2);
    const timing = await promptSession(hybrid.session, prompt, timeoutSeconds, () => hybrid.prompt(prompt));
    const localUsage = emptyUsage();
    for (const run of hybrid.localRuns) addUsage(localUsage, run.localUsage);
    for (const run of hybrid.sidecarRuns) addUsage(localUsage, run.usage);
    const localFailure = hybrid.localRuns.some((run) => run.status !== "completed")
        ? `Local worker status: ${hybrid.localRuns.map((run) => run.status).join(", ")}.`
        : null;
    const answer = lastAssistantText(hybrid.session.messages);
    const emptyResponse = timing.error === null ? emptyFrontierResponseError(answer) : null;
    const error = timing.error ?? localFailure ?? emptyResponse;
    const evidenceLedger = mergeEvidenceClaims(...hybrid.localRuns.map((run) => run.evidenceLedger));
    const coverage = assessCoverage(hybrid.telemetry.controllerPlan.obligations, evidenceLedger);
    return {
      status: error === null ? "completed" : "failed",
      error,
      durationMs: Math.round(timing.durationMs),
      frontierUsage: usageSummary(hybrid.session.messages),
      answer,
      directCommands: hybrid.frontierRepositoryOperations(),
      localDelegations: hybrid.localRuns.length,
      localCommands: hybrid.localRuns.reduce((total, run) => total + run.commandsRun, 0),
      localUsage,
      sidecarDecisions: hybrid.sidecarRuns.length,
      sidecarTakeovers: hybrid.sidecarRuns.filter((run) => run.action === "takeover").length,
      reasoningCharsObserved: hybrid.sidecarRuns.reduce((total, run) => total + run.reasoningCharsObserved, 0),
      sidecarTrace: hybrid.sidecarRuns.map((run) => ({
        toolName: run.toolName,
        action: run.action,
        reason: run.reason,
        durationMs: run.durationMs,
        localTokens: run.usage.total,
        reasoningCharsObserved: run.reasoningCharsObserved,
        parseFallback: run.parseFallback,
        timedOut: run.timedOut,
        source: run.source,
        ...(run.error === undefined ? {} : { error: run.error }),
      })),
      controller: {
        taskKind: hybrid.telemetry.controllerPlan.taskKind,
        route: hybrid.telemetry.controllerPlan.route,
        verifiedEvidence: evidenceLedger.filter((claim) => claim.verified).length,
        coverageRatio: coverage.ratio,
        missingObligations: coverage.missing,
      },
      stages: {
        warmupMs: hybrid.telemetry.warmup.durationMs,
        sidecarMs: hybrid.sidecarRuns.reduce((total, run) => total + run.durationMs, 0),
        localWorkerComputeMs: hybrid.localRuns.filter((run) => run.kind === "worker").reduce((total, run) => total + run.durationMs, 0),
        localBlockingMs: hybrid.telemetry.localBlockingMs,
        literalFollowUpMs: hybrid.localRuns.filter((run) => run.kind === "literal-follow-up").reduce((total, run) => total + run.durationMs, 0),
        citationRepairs: hybrid.telemetry.citationRepairs,
        coverageRepairs: hybrid.telemetry.coverageRepairs,
        answerCoverage: hybrid.telemetry.answerCoverage,
        followUpOperations: [...hybrid.telemetry.followUpOperations],
        planningSuperseded: hybrid.telemetry.planningSuperseded,
      },
    };
  } finally {
    hybrid.session.dispose();
  }
}

export interface BenchmarkOptions {
  /**
   * Run each pair's direct and hybrid legs concurrently. Roughly halves wall
   * clock, but the two legs contend for network and local compute, so treat
   * duration comparisons as approximate; token totals are unaffected.
   */
  parallel?: boolean;
  /** Disable one controller feature for an ablation comparison. */
  ablations?: BenchmarkAblation[];
  /**
   * Reuse a stored direct-baseline result when the prompt, frontier settings,
   * and repository state are unchanged. The control does not depend on
   * hybrid-side code, so this halves the cost of iterating on the harness.
   */
  cacheDirect?: boolean;
}

export async function runBenchmark(
  config: HarnessConfig,
  prompt: string,
  runs = 1,
  options: BenchmarkOptions = {},
): Promise<{ report: BenchmarkReport; reportPath: string }> {
  if (prompt.trim().length === 0) throw new Error("Benchmark prompt cannot be empty.");
  if (!Number.isSafeInteger(runs) || runs < 1 || runs > 10) throw new Error("Benchmark runs must be an integer from 1 to 10.");
  const samples: BenchmarkSample[] = [];

  for (let index = 0; index < runs; index += 1) {
    let direct: ModeResult | undefined;
    let hybrid: ModeResult | undefined;
    let order: BenchmarkSample["order"];
    if (options.parallel === true) {
      order = ["direct", "hybrid"];
      process.stderr.write(`Benchmark run ${index + 1}/${runs}: direct + hybrid in parallel\n`);
      // The concurrent direct leg contends for the same machine, so local
      // workers run slower than their solo-tuned budget assumes; scale the
      // worker timeout by the contention factor in parallel mode only.
      const contendedConfig: HarnessConfig = {
        ...config,
        worker: { ...config.worker, timeoutSeconds: Math.ceil(config.worker.timeoutSeconds * 1.5) },
      };
      [direct, hybrid] = await Promise.all([
        runDirectCached(config, prompt, options.cacheDirect === true),
        runHybrid(contendedConfig, prompt, options.ablations),
      ]);
    } else {
      order = index % 2 === 0 ? ["direct", "hybrid"] : ["hybrid", "direct"];
      for (const mode of order) {
        process.stderr.write(`Benchmark run ${index + 1}/${runs}: ${mode}\n`);
        if (mode === "direct") direct = await runDirectCached(config, prompt, options.cacheDirect === true);
        else hybrid = await runHybrid(config, prompt, options.ablations);
      }
    }
    if (direct === undefined || hybrid === undefined) throw new Error("Benchmark did not complete both modes.");
    samples.push({ run: index + 1, order, direct, hybrid });
  }

  const directFrontier = emptyUsage();
  const hybridFrontier = emptyUsage();
  const hybridLocal = emptyUsage();
  let directDurationMs = 0;
  let hybridDurationMs = 0;
  let sidecarDecisions = 0;
  let sidecarTakeovers = 0;
  let reasoningCharsObserved = 0;
  let successfulPairs = 0;
  for (const sample of samples) {
    if (sample.direct.status !== "completed" || sample.hybrid.status !== "completed" || !answerLooksUsable(sample.direct.answer) || !answerLooksUsable(sample.hybrid.answer)) {
      continue;
    }
    successfulPairs += 1;
    addUsage(directFrontier, sample.direct.frontierUsage);
    addUsage(hybridFrontier, sample.hybrid.frontierUsage);
    addUsage(hybridLocal, sample.hybrid.localUsage);
    directDurationMs += sample.direct.durationMs;
    hybridDurationMs += sample.hybrid.durationMs;
    sidecarDecisions += sample.hybrid.sidecarDecisions;
    sidecarTakeovers += sample.hybrid.sidecarTakeovers;
    reasoningCharsObserved += sample.hybrid.reasoningCharsObserved;
  }
  const frontierTokensAvoided = successfulPairs === 0 ? null : directFrontier.total - hybridFrontier.total;
  const directUncached = directFrontier.input + directFrontier.output;
  const hybridUncached = hybridFrontier.input + hybridFrontier.output;
  const frontierUncachedTokensAvoided = successfulPairs === 0 ? null : directUncached - hybridUncached;
  const id = randomUUID();
  const report: BenchmarkReport = {
    version: 3,
    id,
    createdAt: new Date().toISOString(),
    cwd: config.cwd,
    prompt,
    runs,
    parallel: options.parallel === true,
    ablations: [...(options.ablations ?? [])],
    frontierModel: config.frontier.model,
    frontierThinking: config.frontier.thinking,
    localModel: config.local.model,
    localThinking: config.local.thinking,
    samples,
    totals: {
      successfulPairs,
      failedPairs: runs - successfulPairs,
      directFrontier,
      hybridFrontier,
      hybridLocal,
      frontierTokensAvoided,
      frontierTokenReductionPercent: directFrontier.total === 0 || frontierTokensAvoided === null ? null : (frontierTokensAvoided / directFrontier.total) * 100,
      frontierUncachedTokensAvoided,
      frontierUncachedReductionPercent: directUncached === 0 || frontierUncachedTokensAvoided === null ? null : (frontierUncachedTokensAvoided / directUncached) * 100,
      directDurationMs,
      hybridDurationMs,
      sidecarDecisions,
      sidecarTakeovers,
      reasoningCharsObserved,
    },
  };
  const directory = path.join(config.stateDir, "benchmarks");
  const reportPath = path.join(directory, `${id}.json`);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  return { report, reportPath };
}

export function formatBenchmarkSummary(report: BenchmarkReport): string {
  const percent = report.totals.frontierTokenReductionPercent;
  const avoided = report.totals.frontierTokensAvoided;
  const uncachedAvoided = report.totals.frontierUncachedTokensAvoided;
  const uncachedPercent = report.totals.frontierUncachedReductionPercent;
  const directUncached = report.totals.directFrontier.input + report.totals.directFrontier.output;
  const hybridUncached = report.totals.hybridFrontier.input + report.totals.hybridFrontier.output;
  const validHybridSamples = report.samples.filter((sample) => sample.direct.status === "completed" && sample.hybrid.status === "completed"
    && answerLooksUsable(sample.direct.answer) && answerLooksUsable(sample.hybrid.answer));
  const averageCoverage = validHybridSamples.length === 0 ? 0
    : validHybridSamples.reduce((total, sample) => total + sample.hybrid.controller.coverageRatio, 0) / validHybridSamples.length;
  const literalFollowUps = validHybridSamples.reduce((total, sample) => total + (sample.hybrid.stages.literalFollowUpMs > 0 ? 1 : 0), 0);
  const localBlockingMs = validHybridSamples.reduce((total, sample) => total + sample.hybrid.stages.localBlockingMs, 0);
  if (report.totals.successfulPairs === 0) {
    return [
      "",
      `A/B benchmark invalid: 0/${report.runs} paired runs produced successful answers.`,
      "Token savings are not calculated when either side fails or returns an empty answer.",
      "Inspect the full report errors before rerunning.",
    ].join("\n");
  }
  return [
    "",
    `A/B benchmark (${report.totals.successfulPairs}/${report.runs} valid paired run${report.runs === 1 ? "" : "s"})`,
    ...(report.totals.failedPairs > 0 ? [`Excluded failed pairs: ${report.totals.failedPairs}`] : []),
    `Direct frontier tokens: ${report.totals.directFrontier.total.toLocaleString()} (input ${report.totals.directFrontier.input.toLocaleString()}, output ${report.totals.directFrontier.output.toLocaleString()}, cache read ${report.totals.directFrontier.cacheRead.toLocaleString()})`,
    `Hybrid frontier tokens: ${report.totals.hybridFrontier.total.toLocaleString()} (input ${report.totals.hybridFrontier.input.toLocaleString()}, output ${report.totals.hybridFrontier.output.toLocaleString()}, cache read ${report.totals.hybridFrontier.cacheRead.toLocaleString()})`,
    `Hybrid local tokens: ${report.totals.hybridLocal.total.toLocaleString()} (not frontier subscription traffic)`,
    `Sidecar: ${report.totals.sidecarDecisions} decision(s), ${report.totals.sidecarTakeovers} takeover(s), ${report.totals.reasoningCharsObserved.toLocaleString()} observable reasoning characters inspected`,
    `Evidence controller: ${(averageCoverage * 100).toFixed(0)}% average obligation coverage; ${literalFollowUps} literal follow-up replay(s)`,
    `Local critical-path blocking: ${(localBlockingMs / 1_000).toFixed(1)}s (summed worker compute is reported per sample)`,
    `Reported frontier-token difference including cache reads: ${avoided === null ? "unavailable" : avoided.toLocaleString()}${percent === null ? "" : ` (${percent.toFixed(1)}%)`}`,
    `Non-cache frontier tokens (input + output): direct ${directUncached.toLocaleString()}, hybrid ${hybridUncached.toLocaleString()}`,
    `Non-cache frontier tokens avoided: ${uncachedAvoided === null ? "unavailable" : uncachedAvoided.toLocaleString()}${uncachedPercent === null ? "" : ` (${uncachedPercent.toFixed(1)}%)`}`,
    `Direct elapsed: ${(report.totals.directDurationMs / 1_000).toFixed(1)}s`,
    `Hybrid elapsed: ${(report.totals.hybridDurationMs / 1_000).toFixed(1)}s`,
    ...(report.parallel ? ["Modes ran concurrently: durations include contention and are approximate."] : []),
    ...(report.ablations.length > 0 ? [`Ablations active: ${report.ablations.join(", ")}`] : []),
  ].join("\n");
}
