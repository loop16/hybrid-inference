import { describe, expect, it } from "vitest";
import { countDistinctCitations, scoreAnswer, validateBenchmarkSuite, type SuiteCase } from "../src/suite.js";

const benchmarkCase: SuiteCase = {
  id: "auth-flow",
  title: "Trace auth",
  difficulty: "trace",
  prompt: "Trace authentication.",
  validation: {
    evidence: [
      { label: "configuration", paths: ["src/auth.ts"] },
      { label: "middleware", paths: ["middleware.ts"] },
    ],
    concepts: [{ label: "paid gate", anyOf: ["paid subscription", "token.paid"] }],
    minimumEvidenceMatches: 2,
    minDistinctCitations: 2,
    passScore: 0.8,
  },
};

describe("benchmark suite", () => {
  it("scores evidence citations and concepts separately", () => {
    const score = scoreAnswer(
      "NextAuth starts in `src/auth.ts:9`. Paid subscription access is enforced in `middleware.ts:45`.",
      benchmarkCase,
    );
    expect(score.passed).toBe(true);
    expect(score.evidenceMatched).toEqual(["configuration", "middleware"]);
    expect(score.distinctCitations).toBe(2);
  });

  it("fails when a required evidence group is only named without a line citation", () => {
    const score = scoreAnswer("See src/auth.ts and `middleware.ts:45` for token.paid.", benchmarkCase);
    expect(score.passed).toBe(false);
    expect(score.evidenceMissing).toContain("configuration");
  });

  it("validates manifests and rejects duplicate ids", () => {
    const manifest = { version: 1, name: "test", cases: [benchmarkCase] };
    expect(validateBenchmarkSuite(manifest).cases).toHaveLength(1);
    expect(() => validateBenchmarkSuite({ ...manifest, cases: [benchmarkCase, benchmarkCase] })).toThrow(/Duplicate/);
  });

  it("deduplicates repeated citations", () => {
    expect(countDistinctCitations("`src/auth.ts:9`, again src/auth.ts:9, and `middleware.ts:45`")).toBe(2);
  });

  it("counts extensionless citations for build files and slash paths", () => {
    expect(countDistinctCitations("See `Makefile:12` and `scripts/deploy:44` plus src/auth.ts:9.")).toBe(3);
  });

  it("computes the paired pass-rate difference with a confidence interval", async () => {
    const { pairedPassDifference } = await import("../src/suite.js");
    const pairs = [
      ...Array.from({ length: 10 }, () => ({ direct: true, hybrid: true })),
      ...Array.from({ length: 3 }, () => ({ direct: true, hybrid: false })),
      ...Array.from({ length: 2 }, () => ({ direct: false, hybrid: true })),
    ];
    const result = pairedPassDifference(pairs);
    expect(result.samples).toBe(15);
    expect(result.hybridOnlyPasses).toBe(2);
    expect(result.directOnlyPasses).toBe(3);
    expect(result.difference).toBeCloseTo(-1 / 15, 5);
    expect(result.low).toBeLessThan(result.difference);
    expect(result.high).toBeGreaterThan(0);
    expect(pairedPassDifference([]).samples).toBe(0);
  });

  it("accepts basename line citations under a fully-qualified file heading", () => {
    const score = scoreAnswer([
      "## `src/auth.ts`",
      "The callback starts at `auth.ts:9`.",
      "## `middleware.ts`",
      "The paid gate is at `middleware.ts:45` and checks token.paid.",
    ].join("\n"), benchmarkCase);
    expect(score.evidenceMissing).toEqual([]);
  });

  it("accepts package-relative citations for monorepo evidence paths", () => {
    const monorepoCase: SuiteCase = {
      ...benchmarkCase,
      validation: {
        ...benchmarkCase.validation,
        evidence: [{ label: "hook", paths: ["namely-site/src/hooks/useChartData.ts"] }],
        minimumEvidenceMatches: 1,
        minDistinctCitations: 1,
      },
    };
    expect(scoreAnswer("The cache is set at `src/hooks/useChartData.ts:13`.", monorepoCase).evidenceMatched).toEqual(["hook"]);
  });
});
