import os from "node:os";
import path from "node:path";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { assessCoverage, evidenceClaimsFromText, formatEvidenceLedger, verifyAnswerCitations } from "../src/evidence.js";

describe("verified evidence ledger", () => {
  it("verifies search results against the actual repository line", async () => {
    const claims = await evidenceClaimsFromText(process.cwd(), "./src/controller.ts:1:export type TaskKind = \"lookup\" | \"trace\" | \"diagnosis\" | \"security\" | \"cache\" | \"architecture\";", [
      { id: "route", label: "routing", searchTerms: ["controller", "taskkind"] },
    ]);
    expect(claims).toHaveLength(1);
    expect(claims[0]?.verified).toBe(true);
    expect(claims[0]?.obligationIds).toEqual(["route"]);
  });

  it("associates numbered read output with its file heading", async () => {
    const claims = await evidenceClaimsFromText(process.cwd(), [
      "./src/controller.ts:1-2",
      "1: export type TaskKind = \"lookup\" | \"trace\" | \"diagnosis\" | \"security\" | \"cache\" | \"architecture\";",
      "2: ",
    ].join("\n"));
    expect(claims[0]).toMatchObject({ path: "src/controller.ts", line: 1, verified: true });
  });

  it("reports obligation gaps from verified claims only", async () => {
    const obligations = [
      { id: "route", label: "routing", searchTerms: ["controller"] },
      { id: "missing", label: "missing", searchTerms: ["nonexistent-concept"] },
    ];
    const claims = await evidenceClaimsFromText(process.cwd(), "./src/controller.ts:1:export type TaskKind = \"lookup\" | \"trace\" | \"diagnosis\" | \"security\" | \"cache\" | \"architecture\";", obligations);
    expect(assessCoverage(obligations, claims)).toMatchObject({ covered: ["route"], missing: ["missing"], ratio: 0.5 });
  });

  it("verifies redacted evidence against the equivalently redacted source line", async () => {
    const fixture = await mkdtemp(path.join(os.tmpdir(), "hybrid-evidence-redaction-"));
    try {
      await writeFile(path.join(fixture, "oauth.json"), '{"client_secret":"GOCSPX-sensitive-literal"}\n');
      const claims = await evidenceClaimsFromText(fixture, 'oauth.json:1:{"client_secret":"[REDACTED]"}');
      expect(claims[0]).toMatchObject({ verified: true, text: '{"client_secret":"[REDACTED]"}' });
    } finally {
      await rm(fixture, { recursive: true, force: true });
    }
  });

  it("formats one representative from every obligation before extra arrival-order evidence", () => {
    const obligations = [
      { id: "upstream", label: "upstream producer", searchTerms: ["producer"] },
      { id: "api", label: "API selection", searchTerms: ["route"] },
      { id: "client", label: "client cache", searchTerms: ["hook"] },
    ];
    const claims = [
      ...Array.from({ length: 8 }, (_, index) => ({
        id: `src/producer.ts:${index + 1}`,
        path: "src/producer.ts",
        line: index + 1,
        text: `producer detail ${index + 1}`,
        verified: true,
        source: "search" as const,
        obligationIds: ["upstream"],
      })),
      { id: "src/route.ts:20", path: "src/route.ts", line: 20, text: "route selection", verified: true, source: "search" as const, obligationIds: ["api"] },
      { id: "src/use-data.ts:30", path: "src/use-data.ts", line: 30, text: "hook cache", verified: true, source: "search" as const, obligationIds: ["client"] },
    ];
    const ledger = formatEvidenceLedger(claims, 600, obligations);
    expect(ledger).toContain("src/producer.ts");
    expect(ledger).toContain("src/route.ts:20");
    expect(ledger).toContain("src/use-data.ts:30");
    expect(ledger.indexOf("src/route.ts:20")).toBeLessThan(ledger.lastIndexOf("src/producer.ts"));
  });

  it("detects citations whose file or line does not exist", async () => {
    const result = await verifyAnswerCitations(process.cwd(), "Valid src/controller.ts:1; invalid src/controller.ts:99999 and src/nope.ts:1.");
    expect(result.verified).toBe(1);
    expect(result.invalid).toEqual(expect.arrayContaining(["src/controller.ts:99999", "src/nope.ts:1"]));
  });

  it("uses a Markdown line link to disambiguate a basename citation", async () => {
    const result = await verifyAnswerCitations(
      process.cwd(),
      "The type starts at [`controller.ts:1`](src/controller.ts#L1).",
    );
    expect(result).toMatchObject({ total: 1, verified: 1, invalid: [] });
  });

  it("strips a leading prose parenthesis instead of failing the citation", async () => {
    const result = await verifyAnswerCitations(process.cwd(), "The plan is built here (src/controller.ts:1).");
    expect(result).toMatchObject({ verified: 1, invalid: [] });
  });

  it("strips markdown-link punctuation while keeping bracketed path segments", async () => {
    const result = await verifyAnswerCitations(process.cwd(), "Linked as ([src/evidence.ts:1) in the summary.");
    expect(result).toMatchObject({ verified: 1, invalid: [] });
  });

  it("resolves shorthand citations against a full path cited in the same answer", async () => {
    const result = await verifyAnswerCitations(
      process.cwd(),
      "See src/controller.ts:1 for the type; the same file continues at controller.ts:2.",
    );
    expect(result).toMatchObject({ total: 2, verified: 2, invalid: [] });
  });

  it("resolves a unique multi-segment suffix repo-wide and skips ambiguous shorthand", async () => {
    const result = await verifyAnswerCitations(
      process.cwd(),
      "The evidence module starts at src/evidence.ts:1. An ambiguous mention: config.ts:1.",
    );
    expect(result.invalid).toEqual([]);
    expect(result.verified).toBeGreaterThanOrEqual(1);
  });
});

describe("answer-level coverage", () => {
  const obligations = [
    { id: "producer", label: "state producer", searchTerms: ["auth"] },
    { id: "consumer", label: "enforcement", searchTerms: ["middleware"] },
    { id: "storage", label: "persistence", searchTerms: ["store"] },
  ];
  const claims = [
    { id: "src/auth.ts:9", path: "src/auth.ts", line: 9, text: "callbacks", verified: true, source: "search" as const, obligationIds: ["producer"] },
    { id: "middleware.ts:45", path: "middleware.ts", line: 45, text: "gate", verified: true, source: "search" as const, obligationIds: ["consumer"] },
  ];

  it("separates obligations the answer dropped from ones evidence never supported", async () => {
    const { assessAnswerCoverage } = await import("../src/evidence.js");
    const coverage = assessAnswerCoverage("The callback is at `src/auth.ts:9`.", obligations, claims);
    expect(coverage.reflected).toEqual(["producer"]);
    expect(coverage.unaddressed).toEqual(["consumer"]);
    expect(coverage.unsupported).toEqual(["storage"]);
    expect(coverage.ratio).toBeCloseTo(0.5, 5);
  });

  it("accepts a shortened basename citation as covering its obligation", async () => {
    const { assessAnswerCoverage } = await import("../src/evidence.js");
    const coverage = assessAnswerCoverage(
      "See `auth.ts:9` and the gate in `middleware.ts:45`.",
      obligations,
      claims,
    );
    expect(coverage.unaddressed).toEqual([]);
  });

  it("ignores unverified claims when deciding what the answer owes", async () => {
    const { assessAnswerCoverage } = await import("../src/evidence.js");
    const unverified = claims.map((claim) => ({ ...claim, verified: false }));
    const coverage = assessAnswerCoverage("No citations here.", obligations, unverified);
    expect(coverage.unaddressed).toEqual([]);
    expect(coverage.unsupported).toEqual(["producer", "consumer", "storage"]);
  });

  it("returns ranked evidence pointers for a repair prompt", async () => {
    const { evidencePointersFor } = await import("../src/evidence.js");
    expect(evidencePointersFor("consumer", obligations, claims)).toEqual(["middleware.ts:45"]);
    expect(evidencePointersFor("storage", obligations, claims)).toEqual([]);
  });
});
