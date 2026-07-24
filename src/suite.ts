import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { HarnessConfig } from "./config.js";
import { answerLooksUsable, runBenchmark, type BenchmarkAblation, type BenchmarkReport } from "./benchmark.js";
import { createJudgeService, type JudgeVerdict } from "./judge.js";
import type { UsageSummary } from "./messages.js";
import { verifyAnswerCitations } from "./evidence.js";

export interface EvidenceExpectation {
  label: string;
  paths: string[];
}

export interface ConceptExpectation {
  label: string;
  anyOf: string[];
}

export interface SuiteCase {
  id: string;
  title: string;
  difficulty: "lookup" | "trace" | "diagnosis" | "architecture";
  prompt: string;
  execution?: {
    maxOperations?: number;
    commandOutputBytes?: number;
    maxResultChars?: number;
  };
  validation: {
    evidence: EvidenceExpectation[];
    concepts?: ConceptExpectation[];
    minimumEvidenceMatches?: number;
    minDistinctCitations?: number;
    forbiddenPatterns?: string[];
    passScore?: number;
  };
}

export interface BenchmarkSuite {
  version: 1;
  name: string;
  cases: SuiteCase[];
}

export interface AnswerScore {
  score: number;
  passed: boolean;
  evidenceMatched: string[];
  evidenceMissing: string[];
  conceptsMatched: string[];
  conceptsMissing: string[];
  distinctCitations: number;
  forbiddenMatches: string[];
  verifiedCitations: number;
  invalidCitations: string[];
}

interface ScoredSample {
  run: number;
  direct: AnswerScore;
  hybrid: AnswerScore;
  validPair: boolean;
  directJudge?: JudgeVerdict;
  hybridJudge?: JudgeVerdict;
}

interface SuiteCaseResult {
  case: SuiteCase;
  benchmarkReportPath: string;
  benchmark: BenchmarkReport;
  scores: ScoredSample[];
}

export interface SuiteReport {
  version: 1;
  id: string;
  createdAt: string;
  suiteName: string;
  suitePath: string;
  cwd: string;
  runsPerCase: number;
  cases: SuiteCaseResult[];
  totals: {
    samples: number;
    directPasses: number;
    hybridPasses: number;
    pairedPasses: number;
    excludedPairs: number;
    operationalPairs: number;
    qualityQualifiedPairs: number;
    directFrontier: UsageSummary;
    hybridFrontier: UsageSummary;
    hybridLocal: UsageSummary;
    directDurationMs: number;
    hybridDurationMs: number;
    qualityQualified: {
      directFrontier: UsageSummary;
      hybridFrontier: UsageSummary;
      hybridLocal: UsageSummary;
      directDurationMs: number;
      hybridDurationMs: number;
    };
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) throw new Error(`${label} must be a non-empty string.`);
  return value;
}

function stringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.some((entry) => typeof entry !== "string" || entry.length === 0)) {
    throw new Error(`${label} must be a non-empty string array.`);
  }
  return [...value] as string[];
}

export function validateBenchmarkSuite(value: unknown): BenchmarkSuite {
  if (!isRecord(value) || value.version !== 1 || typeof value.name !== "string" || !Array.isArray(value.cases) || value.cases.length === 0) {
    throw new Error("Benchmark suite must contain version 1, a name, and at least one case.");
  }
  const ids = new Set<string>();
  const cases = value.cases.map((rawCase, index): SuiteCase => {
    if (!isRecord(rawCase) || !isRecord(rawCase.validation)) throw new Error(`cases[${index}] is malformed.`);
    const id = nonEmptyString(rawCase.id, `cases[${index}].id`);
    if (ids.has(id)) throw new Error(`Duplicate benchmark case id: ${id}.`);
    ids.add(id);
    const difficulty = rawCase.difficulty;
    if (difficulty !== "lookup" && difficulty !== "trace" && difficulty !== "diagnosis" && difficulty !== "architecture") {
      throw new Error(`cases[${index}].difficulty is invalid.`);
    }
    const rawEvidence = rawCase.validation.evidence;
    if (!Array.isArray(rawEvidence) || rawEvidence.length === 0) throw new Error(`cases[${index}].validation.evidence must not be empty.`);
    const evidence = rawEvidence.map((item, evidenceIndex): EvidenceExpectation => {
      if (!isRecord(item)) throw new Error(`cases[${index}].validation.evidence[${evidenceIndex}] is malformed.`);
      return {
        label: nonEmptyString(item.label, `cases[${index}].validation.evidence[${evidenceIndex}].label`),
        paths: stringArray(item.paths, `cases[${index}].validation.evidence[${evidenceIndex}].paths`),
      };
    });
    const rawConcepts = rawCase.validation.concepts ?? [];
    if (!Array.isArray(rawConcepts)) throw new Error(`cases[${index}].validation.concepts must be an array.`);
    const concepts = rawConcepts.map((item, conceptIndex): ConceptExpectation => {
      if (!isRecord(item)) throw new Error(`cases[${index}].validation.concepts[${conceptIndex}] is malformed.`);
      return {
        label: nonEmptyString(item.label, `cases[${index}].validation.concepts[${conceptIndex}].label`),
        anyOf: stringArray(item.anyOf, `cases[${index}].validation.concepts[${conceptIndex}].anyOf`),
      };
    });
    const minimumEvidenceMatches = rawCase.validation.minimumEvidenceMatches ?? evidence.length;
    const minDistinctCitations = rawCase.validation.minDistinctCitations ?? evidence.length;
    const passScore = rawCase.validation.passScore ?? 0.75;
    if (!Number.isSafeInteger(minimumEvidenceMatches) || (minimumEvidenceMatches as number) < 1 || (minimumEvidenceMatches as number) > evidence.length) {
      throw new Error(`cases[${index}].validation.minimumEvidenceMatches must be between 1 and ${evidence.length}.`);
    }
    if (!Number.isSafeInteger(minDistinctCitations) || (minDistinctCitations as number) < 1) {
      throw new Error(`cases[${index}].validation.minDistinctCitations must be a positive integer.`);
    }
    if (typeof passScore !== "number" || passScore <= 0 || passScore > 1) throw new Error(`cases[${index}].validation.passScore must be in (0, 1].`);
    const forbiddenPatterns = rawCase.validation.forbiddenPatterns ?? [];
    if (!Array.isArray(forbiddenPatterns) || forbiddenPatterns.some((entry) => typeof entry !== "string")) {
      throw new Error(`cases[${index}].validation.forbiddenPatterns must be a string array.`);
    }
    const rawExecution = rawCase.execution;
    if (rawExecution !== undefined && !isRecord(rawExecution)) throw new Error(`cases[${index}].execution must be an object.`);
    const maxOperations = rawExecution?.maxOperations;
    const commandOutputBytes = rawExecution?.commandOutputBytes;
    const maxResultChars = rawExecution?.maxResultChars;
    if (maxOperations !== undefined && (!Number.isSafeInteger(maxOperations) || (maxOperations as number) < 1 || (maxOperations as number) > 20)) {
      throw new Error(`cases[${index}].execution.maxOperations must be an integer from 1 to 20.`);
    }
    if (commandOutputBytes !== undefined && (!Number.isSafeInteger(commandOutputBytes) || (commandOutputBytes as number) < 1_024 || (commandOutputBytes as number) > 1_048_576)) {
      throw new Error(`cases[${index}].execution.commandOutputBytes must be an integer from 1024 to 1048576.`);
    }
    if (maxResultChars !== undefined && (!Number.isSafeInteger(maxResultChars) || (maxResultChars as number) < 1_000 || (maxResultChars as number) > 100_000)) {
      throw new Error(`cases[${index}].execution.maxResultChars must be an integer from 1000 to 100000.`);
    }
    return {
      id,
      title: nonEmptyString(rawCase.title, `cases[${index}].title`),
      difficulty,
      prompt: nonEmptyString(rawCase.prompt, `cases[${index}].prompt`),
      ...(rawExecution === undefined ? {} : {
        execution: {
          ...(maxOperations === undefined ? {} : { maxOperations: maxOperations as number }),
          ...(commandOutputBytes === undefined ? {} : { commandOutputBytes: commandOutputBytes as number }),
          ...(maxResultChars === undefined ? {} : { maxResultChars: maxResultChars as number }),
        },
      }),
      validation: {
        evidence,
        concepts,
        minimumEvidenceMatches: minimumEvidenceMatches as number,
        minDistinctCitations: minDistinctCitations as number,
        forbiddenPatterns: [...forbiddenPatterns] as string[],
        passScore,
      },
    };
  });
  return { version: 1, name: value.name, cases };
}

function pathIsCited(answer: string, expectedPath: string): boolean {
  const normalizedAnswer = answer.replaceAll("\\", "/").toLowerCase();
  const normalizedPath = expectedPath.replace(/^\.\//, "").replaceAll("\\", "/").toLowerCase();
  const segments = normalizedPath.split("/");
  const pathVariants = [normalizedPath, ...(segments.length > 1 ? [segments.slice(1).join("/")] : [])];
  for (const candidate of pathVariants) {
    const escaped = candidate.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`${escaped}(?:\`)?:(?:line\\s*)?\\d+`, "i").test(normalizedAnswer)) return true;
    if (!normalizedAnswer.includes(candidate)) continue;
    const baseName = path.basename(candidate);
    const escapedBase = baseName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`${escapedBase}(?:\`)?:(?:line\\s*)?\\d+`, "i").test(normalizedAnswer)) return true;
  }
  return false;
}

export function countDistinctCitations(answer: string): number {
  // Accepts dotted filenames, slash paths without an extension, and common
  // extensionless build files (Makefile:12, scripts/deploy:44).
  const citation = /(?:^|[`\s(])((?:[\w@./()[\]-]+\.[a-z0-9]+)|(?:[\w@()[\]-]+(?:\/[\w@.()[\]-]+)+)|(?:makefile|dockerfile|rakefile|gemfile|procfile|justfile|caddyfile|vagrantfile)):(\d+)/gim;
  const matches = answer.matchAll(citation);
  return new Set([...matches].map((match) => `${match[1]?.trim().toLowerCase()}:${match[2]}`)).size;
}

export function scoreAnswer(answer: string, benchmarkCase: SuiteCase): AnswerScore {
  const evidenceMatched = benchmarkCase.validation.evidence
    .filter((expectation) => expectation.paths.some((expectedPath) => pathIsCited(answer, expectedPath)))
    .map((expectation) => expectation.label);
  const evidenceMissing = benchmarkCase.validation.evidence.map((expectation) => expectation.label).filter((label) => !evidenceMatched.includes(label));
  const lower = answer.toLowerCase();
  const concepts = benchmarkCase.validation.concepts ?? [];
  const conceptsMatched = concepts.filter((expectation) => expectation.anyOf.some((term) => lower.includes(term.toLowerCase()))).map((expectation) => expectation.label);
  const conceptsMissing = concepts.map((expectation) => expectation.label).filter((label) => !conceptsMatched.includes(label));
  const distinctCitations = countDistinctCitations(answer);
  const forbiddenMatches = (benchmarkCase.validation.forbiddenPatterns ?? []).filter((pattern) => new RegExp(pattern, "i").test(answer));

  const evidencePoints = evidenceMatched.length * 2;
  const conceptPoints = conceptsMatched.length;
  const citationPoints = distinctCitations >= (benchmarkCase.validation.minDistinctCitations ?? 1) ? 1 : 0;
  const possiblePoints = benchmarkCase.validation.evidence.length * 2 + concepts.length + 1;
  const score = possiblePoints === 0 ? 0 : (evidencePoints + conceptPoints + citationPoints) / possiblePoints;
  const passed = forbiddenMatches.length === 0
    && evidenceMatched.length >= (benchmarkCase.validation.minimumEvidenceMatches ?? benchmarkCase.validation.evidence.length)
    && score >= (benchmarkCase.validation.passScore ?? 0.75);
  return {
    score,
    passed,
    evidenceMatched,
    evidenceMissing,
    conceptsMatched,
    conceptsMissing,
    distinctCitations,
    forbiddenMatches,
    verifiedCitations: distinctCitations,
    invalidCitations: [],
  };
}

export interface PairedDifference {
  samples: number;
  hybridOnlyPasses: number;
  directOnlyPasses: number;
  difference: number;
  low: number;
  high: number;
}

/**
 * Paired pass-rate difference (hybrid minus direct) with a 95% confidence
 * interval, using the standard paired-proportions normal approximation on
 * discordant pairs. With few samples the interval is wide — that is the
 * point: a two-pass gap at n=15 should not be reported as a settled result.
 */
export function pairedPassDifference(pairs: ReadonlyArray<{ direct: boolean; hybrid: boolean }>): PairedDifference {
  const samples = pairs.length;
  const hybridOnlyPasses = pairs.filter((pair) => pair.hybrid && !pair.direct).length;
  const directOnlyPasses = pairs.filter((pair) => pair.direct && !pair.hybrid).length;
  if (samples === 0) return { samples, hybridOnlyPasses, directOnlyPasses, difference: 0, low: 0, high: 0 };
  const difference = (hybridOnlyPasses - directOnlyPasses) / samples;
  const spread = hybridOnlyPasses + directOnlyPasses - ((hybridOnlyPasses - directOnlyPasses) ** 2) / samples;
  const standardError = Math.sqrt(Math.max(0, spread)) / samples;
  return {
    samples,
    hybridOnlyPasses,
    directOnlyPasses,
    difference,
    low: difference - 1.96 * standardError,
    high: difference + 1.96 * standardError,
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

export async function loadBenchmarkSuite(suitePath: string): Promise<BenchmarkSuite> {
  return validateBenchmarkSuite(JSON.parse(await readFile(suitePath, "utf8")) as unknown);
}

export interface SuiteOptions {
  judge?: boolean;
  /** Run each pair's direct and hybrid legs concurrently; durations become approximate. */
  parallel?: boolean;
  /** Reuse stored direct-baseline results whose inputs are unchanged. */
  cacheDirect?: boolean;
  ablations?: BenchmarkAblation[];
}

export async function runBenchmarkSuite(
  config: HarnessConfig,
  suitePath: string,
  runsPerCase = 1,
  selectedCaseIds: string[] = [],
  options: SuiteOptions = {},
): Promise<{ report: SuiteReport; reportPath: string }> {
  const suite = await loadBenchmarkSuite(suitePath);
  const selected = selectedCaseIds.length === 0 ? suite.cases : suite.cases.filter((entry) => selectedCaseIds.includes(entry.id));
  const missingIds = selectedCaseIds.filter((id) => !suite.cases.some((entry) => entry.id === id));
  if (missingIds.length > 0) throw new Error(`Unknown suite case id(s): ${missingIds.join(", ")}.`);
  if (selected.length === 0) throw new Error("No benchmark cases selected.");
  const judge = options.judge === true ? await createJudgeService(config) : undefined;

  const cases: SuiteCaseResult[] = [];
  const totals: SuiteReport["totals"] = {
    samples: 0,
    directPasses: 0,
    hybridPasses: 0,
    pairedPasses: 0,
    excludedPairs: 0,
    operationalPairs: 0,
    qualityQualifiedPairs: 0,
    directFrontier: emptyUsage(),
    hybridFrontier: emptyUsage(),
    hybridLocal: emptyUsage(),
    directDurationMs: 0,
    hybridDurationMs: 0,
    qualityQualified: {
      directFrontier: emptyUsage(),
      hybridFrontier: emptyUsage(),
      hybridLocal: emptyUsage(),
      directDurationMs: 0,
      hybridDurationMs: 0,
    },
  };
  for (const benchmarkCase of selected) {
    process.stderr.write(`\nSuite case ${benchmarkCase.id}: ${benchmarkCase.title}\n`);
    const caseConfig: HarnessConfig = {
      ...config,
      worker: {
        ...config.worker,
        maxCommands: benchmarkCase.execution?.maxOperations ?? config.worker.maxCommands,
        commandOutputBytes: benchmarkCase.execution?.commandOutputBytes ?? config.worker.commandOutputBytes,
        maxResultChars: benchmarkCase.execution?.maxResultChars ?? config.worker.maxResultChars,
      },
    };
    const result = await runBenchmark(caseConfig, benchmarkCase.prompt, runsPerCase, {
      parallel: options.parallel === true,
      cacheDirect: options.cacheDirect === true,
      ...(options.ablations === undefined ? {} : { ablations: options.ablations }),
    });
    const scores: ScoredSample[] = [];
    for (const sample of result.report.samples) {
      const direct = scoreAnswer(sample.direct.answer, benchmarkCase);
      const hybrid = scoreAnswer(sample.hybrid.answer, benchmarkCase);
      const [directCitations, hybridCitations] = await Promise.all([
        verifyAnswerCitations(config.cwd, sample.direct.answer),
        verifyAnswerCitations(config.cwd, sample.hybrid.answer),
      ]);
      direct.verifiedCitations = directCitations.verified;
      direct.invalidCitations = directCitations.invalid;
      hybrid.verifiedCitations = hybridCitations.verified;
      hybrid.invalidCitations = hybridCitations.invalid;
      if (directCitations.invalid.length > 0) direct.passed = false;
      if (hybridCitations.invalid.length > 0) hybrid.passed = false;
      // Token and duration totals follow the benchmark layer's convention:
      // only pairs where both modes completed with a usable answer count.
      const validPair = sample.direct.status === "completed" && sample.hybrid.status === "completed"
        && answerLooksUsable(sample.direct.answer) && answerLooksUsable(sample.hybrid.answer);
      totals.samples += 1;
      if (direct.passed) totals.directPasses += 1;
      if (hybrid.passed) totals.hybridPasses += 1;
      if (direct.passed && hybrid.passed) totals.pairedPasses += 1;
      if (validPair) {
        totals.operationalPairs += 1;
        addUsage(totals.directFrontier, sample.direct.frontierUsage);
        addUsage(totals.hybridFrontier, sample.hybrid.frontierUsage);
        addUsage(totals.hybridLocal, sample.hybrid.localUsage);
        totals.directDurationMs += sample.direct.durationMs;
        totals.hybridDurationMs += sample.hybrid.durationMs;
      } else {
        totals.excludedPairs += 1;
      }
      if (validPair && direct.passed && hybrid.passed) {
        totals.qualityQualifiedPairs += 1;
        addUsage(totals.qualityQualified.directFrontier, sample.direct.frontierUsage);
        addUsage(totals.qualityQualified.hybridFrontier, sample.hybrid.frontierUsage);
        addUsage(totals.qualityQualified.hybridLocal, sample.hybrid.localUsage);
        totals.qualityQualified.directDurationMs += sample.direct.durationMs;
        totals.qualityQualified.hybridDurationMs += sample.hybrid.durationMs;
      }
      const scored: ScoredSample = { run: sample.run, direct, hybrid, validPair };
      if (judge !== undefined) {
        [scored.directJudge, scored.hybridJudge] = await Promise.all([
          judge.judge(benchmarkCase, sample.direct.answer),
          judge.judge(benchmarkCase, sample.hybrid.answer),
        ]);
      }
      scores.push(scored);
    }
    cases.push({ case: benchmarkCase, benchmarkReportPath: result.reportPath, benchmark: result.report, scores });
  }

  const id = randomUUID();
  const report: SuiteReport = {
    version: 1,
    id,
    createdAt: new Date().toISOString(),
    suiteName: suite.name,
    suitePath,
    cwd: config.cwd,
    runsPerCase,
    cases,
    totals,
  };
  const directory = path.join(config.stateDir, "benchmarks", "suites");
  const reportPath = path.join(directory, `${id}.json`);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  return { report, reportPath };
}

export function formatSuiteSummary(report: SuiteReport): string {
  const lines = [
    "",
    `Benchmark suite: ${report.suiteName}`,
    `Quality passes: direct ${report.totals.directPasses}/${report.totals.samples}, hybrid ${report.totals.hybridPasses}/${report.totals.samples}, paired ${report.totals.pairedPasses}/${report.totals.samples}`,
    (() => {
      const paired = pairedPassDifference(report.cases.flatMap((entry) => entry.scores.map((score) => ({ direct: score.direct.passed, hybrid: score.hybrid.passed }))));
      return `Paired pass-rate difference (hybrid - direct): ${(paired.difference * 100).toFixed(1)}% ` +
        `(95% CI ${(paired.low * 100).toFixed(1)}% to ${(paired.high * 100).toFixed(1)}%; ` +
        `hybrid-only passes ${paired.hybridOnlyPasses}, direct-only ${paired.directOnlyPasses})`;
    })(),
  ];
  for (const result of report.cases) {
    for (const score of result.scores) {
      const sample = result.benchmark.samples.find((entry) => entry.run === score.run)!;
      lines.push(
        `${result.case.id} run ${score.run}: direct ${(score.direct.score * 100).toFixed(0)}% ${score.direct.passed ? "PASS" : "FAIL"}, ` +
        `hybrid ${(score.hybrid.score * 100).toFixed(0)}% ${score.hybrid.passed ? "PASS" : "FAIL"}; ` +
        `frontier tokens ${sample.direct.frontierUsage.total.toLocaleString()} -> ${sample.hybrid.frontierUsage.total.toLocaleString()}, ` +
        `local ${sample.hybrid.localUsage.total.toLocaleString()}; ` +
        `time ${(sample.direct.durationMs / 1_000).toFixed(1)}s -> ${(sample.hybrid.durationMs / 1_000).toFixed(1)}s`,
      );
      const failureDetail = (entry: AnswerScore): string => {
        const parts = [...entry.evidenceMissing, ...entry.conceptsMissing];
        if (entry.forbiddenMatches.length > 0) parts.push(`forbidden pattern: ${entry.forbiddenMatches.join(", ")}`);
        if (entry.invalidCitations.length > 0) parts.push(`invalid citations: ${entry.invalidCitations.slice(0, 4).join(", ")}`);
        return parts.join(", ") || "score threshold";
      };
      if (!score.direct.passed) lines.push(`  direct missing: ${failureDetail(score.direct)}`);
      if (!score.hybrid.passed) lines.push(`  hybrid missing: ${failureDetail(score.hybrid)}`);
      if (!score.validPair) lines.push("  excluded from token/time totals: a mode failed or returned an unusable answer");
      if (score.directJudge !== undefined && score.hybridJudge !== undefined) {
        lines.push(
          `  local judge: direct ${(score.directJudge.score * 100).toFixed(0)}% ${score.directJudge.verdict}, ` +
          `hybrid ${(score.hybridJudge.score * 100).toFixed(0)}% ${score.hybridJudge.verdict}` +
          `${score.hybridJudge.missing.length > 0 ? `; hybrid judge missing: ${score.hybridJudge.missing.slice(0, 3).join(", ")}` : ""}`,
        );
      }
    }
  }
  const avoided = report.totals.directFrontier.total - report.totals.hybridFrontier.total;
  const qualityAvoided = report.totals.qualityQualified.directFrontier.total - report.totals.qualityQualified.hybridFrontier.total;
  const excluded = report.totals.excludedPairs;
  lines.push(
    ...(excluded > 0 ? [`Excluded pairs (not in token/time totals): ${excluded}/${report.totals.samples}`] : []),
    `Operational pairs: ${report.totals.operationalPairs}/${report.totals.samples}; frontier tokens ${report.totals.directFrontier.total.toLocaleString()} -> ${report.totals.hybridFrontier.total.toLocaleString()} (${avoided.toLocaleString()} difference)`,
    `Quality-qualified pairs (both passed): ${report.totals.qualityQualifiedPairs}/${report.totals.samples}; frontier tokens ${report.totals.qualityQualified.directFrontier.total.toLocaleString()} -> ${report.totals.qualityQualified.hybridFrontier.total.toLocaleString()} (${qualityAvoided.toLocaleString()} difference)`,
    `Quality-qualified local tokens: ${report.totals.qualityQualified.hybridLocal.total.toLocaleString()}`,
    `Quality-qualified elapsed: ${(report.totals.qualityQualified.directDurationMs / 1_000).toFixed(1)}s -> ${(report.totals.qualityQualified.hybridDurationMs / 1_000).toFixed(1)}s`,
  );
  return lines.join("\n");
}
