import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai";
import type { HarnessConfig } from "./config.js";
import { localModelsConfig, parseModelRef } from "./config.js";
import { lastAssistantText, usageSummary, type UsageSummary } from "./messages.js";
import { warmOllamaModel } from "./ollama.js";
import type { SuiteCase } from "./suite.js";
import { resolveProjectFile } from "./repository-tools.js";
import { redactSensitiveText } from "./redaction.js";

export interface JudgeVerdict {
  score: number;
  verdict: "pass" | "fail";
  missing: string[];
  rationale: string;
  parseFallback: boolean;
  usage: UsageSummary;
  durationMs: number;
  error?: string;
}

export function parseJudgeVerdict(text: string): Pick<JudgeVerdict, "score" | "verdict" | "missing" | "rationale" | "parseFallback"> {
  const match = text.match(/\{[\s\S]*\}/);
  if (match !== null) {
    try {
      const parsed = JSON.parse(match[0]) as Record<string, unknown>;
      const rawScore = typeof parsed.score === "number" && Number.isFinite(parsed.score) ? parsed.score : undefined;
      if (rawScore !== undefined) {
        const score = Math.min(1, Math.max(0, rawScore > 1 ? rawScore / 100 : rawScore));
        // A small judge model sometimes emits contradictory pairs such as
        // score 0 with verdict "pass"; an extreme score outranks the label.
        const claimedPass = parsed.verdict === "pass" || (parsed.verdict === undefined && score >= 0.75);
        return {
          score,
          verdict: claimedPass && score > 0.25 ? "pass" : "fail",
          missing: Array.isArray(parsed.missing) ? parsed.missing.filter((item): item is string => typeof item === "string").slice(0, 10) : [],
          rationale: typeof parsed.rationale === "string" ? parsed.rationale.slice(0, 500) : "",
          parseFallback: false,
        };
      }
    } catch {
      // Fall through to the fallback verdict below.
    }
  }
  return { score: 0, verdict: "fail", missing: [], rationale: "Judge output was not valid JSON.", parseFallback: true };
}

export function citationLinesForExpectedPath(answer: string, expectedPath: string): number[] {
  const normalized = expectedPath.replace(/^\.\//, "").replaceAll("\\", "/");
  const segments = normalized.split("/");
  const variants = [normalized, ...(segments.length > 1 ? [segments.slice(1).join("/")] : [])];
  const lines: number[] = [];
  for (const variant of variants) {
    const escaped = variant.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    for (const match of answer.matchAll(new RegExp(`${escaped}(?:\\x60)?:(?:line\\s*)?(\\d+)`, "gi"))) {
      lines.push(Number.parseInt(match[1]!, 10));
    }
    for (const match of answer.matchAll(new RegExp(`\\((?:\\./)?${escaped}#L(\\d+)`, "gi"))) {
      lines.push(Number.parseInt(match[1]!, 10));
    }
  }
  return [...new Set(lines.filter((line) => Number.isSafeInteger(line) && line > 0))];
}

function relevantFallbackLines(source: readonly string[], label: string): number[] {
  const terms = label.toLowerCase().match(/[a-z0-9_-]{4,}/g) ?? [];
  const ranked = source.map((line, index) => ({
    line: index + 1,
    score: terms.reduce((total, term) => total + (line.toLowerCase().includes(term) ? 1 : 0), 0),
  })).filter((entry) => entry.score > 0)
    .sort((left, right) => right.score - left.score || left.line - right.line);
  return (ranked.length > 0 ? ranked : [{ line: 1, score: 0 }]).slice(0, 2).map((entry) => entry.line);
}

interface JudgeResources {
  settingsManager: SettingsManager;
  resourceLoader: DefaultResourceLoader;
}

export class JudgeService {
  private readonly agentDir: string;
  private resources: Promise<JudgeResources> | undefined;

  constructor(
    private readonly config: HarnessConfig,
    private readonly modelRuntime: ModelRuntime,
    private readonly localModel: Model<any>,
  ) {
    this.agentDir = path.join(config.stateDir, "judge-agent");
  }

  private loadResources(): Promise<JudgeResources> {
    this.resources ??= (async (): Promise<JudgeResources> => {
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
          "You are a strict, impartial grader of repository-question answers.",
          "You receive the question, the required evidence groups, and one candidate answer.",
          "Judge only whether the answer covers the required evidence with concrete path:line citations and correct concepts.",
          "Penalize answers that hedge, cite files without line numbers, or omit a required evidence group.",
          "A deterministic citation index is supplied. Never claim a required path lacks a citation when that index lists line numbers for it; instead fact-check the cited claim against its excerpt.",
          "Score proportionally to covered groups and concepts. Reserve score 0 for an answer that covers none of them, and score 1 only when none are missing.",
          "Do not reward verbosity. Do not assume facts that are absent from the answer.",
          "Return exactly one JSON object and no markdown:",
          "{\"score\":0.0-1.0,\"verdict\":\"pass|fail\",\"missing\":[\"evidence group labels not covered\"],\"rationale\":\"one short sentence\"}.",
        ].join("\n"),
      });
      await resourceLoader.reload();
      return { settingsManager, resourceLoader };
    })();
    return this.resources;
  }

  /** Never throws: any failure is returned as a fail verdict with an error message. */
  async judge(benchmarkCase: SuiteCase, answer: string): Promise<JudgeVerdict> {
    const started = performance.now();
    let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
    let timeout: NodeJS.Timeout | undefined;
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
      timeout = setTimeout(() => { void session?.abort(); }, Math.min(30, this.config.worker.timeoutSeconds) * 1_000);
      const expectations = benchmarkCase.validation.evidence
        .map((expectation) => `- ${expectation.label}: one of ${expectation.paths.join(", ")}`)
        .join("\n");
      const concepts = (benchmarkCase.validation.concepts ?? [])
        .map((expectation) => `- ${expectation.label}: any of ${expectation.anyOf.join(", ")}`)
        .join("\n");
      const citationIndex = benchmarkCase.validation.evidence.map((expectation) => {
        const cited = expectation.paths.flatMap((expectedPath) =>
          citationLinesForExpectedPath(answer, expectedPath).map((line) => `${expectedPath}:${line}`));
        return `- ${expectation.label}: ${cited.length > 0 ? cited.join(", ") : "NO ALLOWED PATH CITED"}`;
      }).join("\n");
      const conceptIndex = (benchmarkCase.validation.concepts ?? []).map((expectation) => {
        const matched = expectation.anyOf.filter((term) => answer.toLowerCase().includes(term.toLowerCase()));
        return `- ${expectation.label}: ${matched.length > 0 ? `matched ${matched.join(", ")}` : "NO REQUIRED TERM MATCHED"}`;
      }).join("\n");
      const groundTruth: string[] = [];
      let groundTruthChars = 0;
      for (const expectation of benchmarkCase.validation.evidence) {
        const cited = expectation.paths
          .map((expectedPath) => ({ expectedPath, lines: citationLinesForExpectedPath(answer, expectedPath) }))
          .find((entry) => entry.lines.length > 0);
        const expectedPath = cited?.expectedPath ?? expectation.paths[0];
        if (expectedPath === undefined || groundTruthChars >= 6_000) continue;
        try {
          const target = await resolveProjectFile(this.config.cwd, expectedPath);
          const source = (await readFile(target, "utf8")).split(/\r?\n/);
          const anchorLines = cited?.lines.length ? cited.lines.slice(0, 2) : relevantFallbackLines(source, expectation.label);
          for (const citedLine of anchorLines) {
            if (groundTruthChars >= 6_000) break;
            const start = Math.max(1, citedLine - 4);
            const end = Math.min(source.length, citedLine + 8);
            const excerpt = redactSensitiveText([
              `${expectation.label} — ${expectedPath}:${start}-${end}`,
              ...source.slice(start - 1, end).map((line, index) => `${start + index}: ${line}`),
            ].join("\n")).text;
            const remaining = 6_000 - groundTruthChars;
            groundTruth.push(excerpt.slice(0, remaining));
            groundTruthChars += Math.min(excerpt.length, remaining);
          }
        } catch {
          // The deterministic citation verifier reports missing paths; the
          // optional LLM judge can continue with the remaining excerpts.
        }
      }
      await session.prompt([
        `QUESTION:\n${benchmarkCase.prompt.slice(0, 2_000)}`,
        `REQUIRED EVIDENCE GROUPS (each needs a path:line citation):\n${expectations || "<none>"}`,
        `REQUIRED CONCEPTS:\n${concepts || "<none>"}`,
        `DETERMINISTIC CANDIDATE INDEX:\n${citationIndex || "<no evidence groups>"}\n${conceptIndex || "<no concept groups>"}`,
        `PASS THRESHOLD FOR THIS CASE: ${benchmarkCase.validation.passScore ?? 0.75}`,
        `REPOSITORY EXCERPTS FOR FACT CHECKING:\n${groundTruth.join("\n\n") || "<none available>"}`,
        `CANDIDATE ANSWER:\n${redactSensitiveText(answer.slice(0, 8_000)).text || "<empty answer>"}`,
      ].join("\n\n"), { expandPromptTemplates: false, source: "rpc" });
      return {
        ...parseJudgeVerdict(lastAssistantText(session.messages)),
        usage: usageSummary(session.messages),
        durationMs: Math.round(performance.now() - started),
      };
    } catch (error) {
      return {
        score: 0,
        verdict: "fail",
        missing: [],
        rationale: "Judge session failed.",
        parseFallback: true,
        usage: session === undefined ? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } : usageSummary(session.messages),
        durationMs: Math.round(performance.now() - started),
        error: error instanceof Error ? error.message : String(error),
      };
    } finally {
      clearTimeout(timeout);
      session?.dispose();
    }
  }
}

export async function createJudgeService(config: HarnessConfig): Promise<JudgeService> {
  await mkdir(config.stateDir, { recursive: true, mode: 0o700 });
  const modelsPath = path.join(config.stateDir, "models.json");
  await writeFile(modelsPath, `${JSON.stringify(localModelsConfig(config), null, 2)}\n`, { mode: 0o600 });
  const runtime = await ModelRuntime.create({ modelsPath });
  const localRef = parseModelRef(config.local.model);
  const localModel = runtime.getModel(localRef.provider, localRef.id);
  if (localModel === undefined) {
    throw new Error(`Local judge model ${config.local.model} was not registered from ${modelsPath}.`);
  }
  await warmOllamaModel(config.local.ollamaHost, localRef.id).catch(() => {});
  return new JudgeService(config, runtime, localModel);
}
