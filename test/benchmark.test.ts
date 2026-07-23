import { describe, expect, it } from "vitest";
import { answerLooksUsable, emptyFrontierResponseError } from "../src/benchmark.js";

describe("benchmark answer quality gate", () => {
  it("accepts a concise evidence-backed answer", () => {
    expect(answerLooksUsable("NextAuth is initialized in src/auth.ts:9.")).toBe(true);
  });

  it("rejects short self-reported evidence failures", () => {
    expect(answerLooksUsable("I couldn't determine the line because the read budget was exhausted before retrieval.")).toBe(false);
    expect(answerLooksUsable("The repository was inaccessible, so I cannot provide citations.")).toBe(false);
    expect(answerLooksUsable("The evidence did not include the exact line number, so I can't confirm it without guessing.")).toBe(false);
    expect(answerLooksUsable("The repository inspection omitted line numbers, so I cannot provide exact citations.")).toBe(false);
  });

  it("does not mistake application validation language for a benchmark failure", () => {
    expect(answerLooksUsable("Lines 18-19 reject missing tokens with HTTP 400, then line 25 consumes the reset token.")).toBe(true);
  });

  it("accepts a substantially cited answer that explicitly identifies one evidence gap", () => {
    expect(answerLooksUsable([
      "The callback sets the paid claim in src/auth.ts:67.",
      "Middleware consumes it in src/middleware.ts:46.",
      "The available evidence did not include the unrelated webhook implementation.",
    ].join("\n"))).toBe(true);
  });

  it("labels a provider completion with no assistant answer as an explicit error", () => {
    expect(emptyFrontierResponseError("  ")).toBe("Frontier provider returned no assistant answer.");
    expect(emptyFrontierResponseError("A real answer")).toBeNull();
  });
});
