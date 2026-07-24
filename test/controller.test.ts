import { describe, expect, it } from "vitest";
import { buildCoverageRepairQuery, buildEvidencePlan, classifyTask, recommendRoute } from "../src/controller.js";

describe("evidence controller", () => {
  it("uses task-specific cache branches instead of generic producer/consumer roles", () => {
    const plan = buildEvidencePlan("Explain the cache key, TTL, background refresh, filtering, timeout, and fallback behavior with citations.");
    expect(plan.taskKind).toBe("cache");
    expect(plan.branches.map((branch) => branch.id)).toEqual(["cache-core", "cache-failure"]);
    expect(plan.obligations.map((item) => item.id)).toContain("fallback");
  });

  it("keeps exact symbol lookups as direct candidates", () => {
    const plan = buildEvidencePlan("Which file and line defines createHybridHarness?");
    expect(plan.taskKind).toBe("lookup");
    expect(plan.route).toBe("direct-candidate");
  });

  it("classifies security and cross-system architecture independently", () => {
    expect(classifyTask("Audit authorization bypasses and committed secrets")).toBe("security");
    expect(classifyTask("Map the Python-to-API-to-client pipeline end-to-end")).toBe("architecture");
  });

  it("adds a distinct redacted credential-file obligation when explicitly requested", () => {
    const plan = buildEvidencePlan("Audit the OAuth client-secret file and authorization bypasses without exposing values.");
    expect(plan.obligations.map((obligation) => obligation.id)).toContain("secret-file");
    expect(plan.branches.find((branch) => branch.id === "bypasses")?.obligationIds).toContain("secret-file");
  });

  it("does not mistake conceptual slashes or API routes for source-file paths", () => {
    const plan = buildEvidencePlan("Trace JWT/session propagation into /api/v1/movers with exact citations.");
    expect(plan.features.explicitPath).toBe(false);
    expect(plan.route).toBe("local-fanout");
    expect(recommendRoute(plan)?.action).toBe("takeover");
  });

  it("does not treat capitalized framework names as explicit file paths", () => {
    const plan = buildEvidencePlan(
      "Trace OHLCV data end-to-end: how the Python update job creates and uploads symbol JSON, how the Next.js API chooses demo data, and how the chart hook caches it. Cite exact files and lines.",
    );
    expect(plan.features.explicitPath).toBe(false);
    expect(plan.taskKind).toBe("architecture");
    expect(plan.route).toBe("local-fanout");
  });

  it("still recognizes genuine file mentions as explicit paths", () => {
    expect(buildEvidencePlan("Where in middleware.ts is the matcher config defined?").features.explicitPath).toBe(true);
    expect(buildEvidencePlan("Read src/app/api/movers/route.ts and explain it.").features.explicitPath).toBe(true);
  });

  it("extracts URL route mentions for deterministic entry-point seeding", async () => {
    const { extractRouteMentions } = await import("../src/controller.js");
    expect(extractRouteMentions("Analyze the /api/movers execution path and how /api/v1/movers enforces it.")).toEqual([
      "/api/movers",
      "/api/v1/movers",
    ]);
    expect(extractRouteMentions("Trace authentication with citations.")).toEqual([]);
  });

  it("keeps a lifecycle trace classified as trace despite one failure mention", () => {
    const request = "Trace the complete subscription lifecycle from checkout through webhook verification, including cancellation and payment failure.";
    expect(classifyTask(request)).toBe("trace");
    expect(buildEvidencePlan(request).obligations[0]?.searchTerms.slice(0, 3)).toEqual(["subscription", "lifecycle", "checkout"]);
  });

  it("builds a deterministic repair search from only missing obligations", () => {
    const plan = buildEvidencePlan("Explain cache keys, refresh, invalidation, timeout, and fallback behavior.");
    const query = buildCoverageRepairQuery(plan.obligations, ["write-refresh"]);
    expect(query).toContain("refresh");
    expect(query).toContain("invalidate");
    expect(query).not.toContain("timeout");
  });
});

describe("concept seeding", () => {
  it("extracts named symbols and acronyms from a concept-shaped request", async () => {
    const { extractConceptMentions } = await import("../src/controller.js");
    const concepts = extractConceptMentions(
      "Trace how a user becomes authorized for paid access. Start with the NextAuth callbacks, follow paid state into the JWT/session, then explain how middleware enforces it.",
    );
    expect(concepts).toContain("NextAuth");
    expect(concepts).toContain("JWT");
    expect(concepts).not.toContain("Trace");
  });

  it("prefers backtick-quoted identifiers and drops prose verbs", async () => {
    const { extractConceptMentions } = await import("../src/controller.js");
    const concepts = extractConceptMentions("Explain how `useChartData` calls the API and caches it.");
    expect(concepts[0]).toBe("useChartData");
    expect(concepts).not.toContain("Explain");
  });

  it("returns nothing for a request that names no symbols", async () => {
    const { extractConceptMentions } = await import("../src/controller.js");
    expect(extractConceptMentions("explain the cache and the timeout with exact lines")).toEqual([]);
  });
});
