import { describe, expect, it } from "vitest";
import { citationLinesForExpectedPath, parseJudgeVerdict } from "../src/judge.js";

describe("judge verdict parser", () => {
  it("accepts a verdict JSON object embedded in model text", () => {
    expect(parseJudgeVerdict('grade: {"score":0.8,"verdict":"pass","missing":[],"rationale":"covers both groups"}')).toEqual({
      score: 0.8,
      verdict: "pass",
      missing: [],
      rationale: "covers both groups",
      parseFallback: false,
    });
  });

  it("normalizes percentage scores and derives a verdict when absent", () => {
    expect(parseJudgeVerdict('{"score":80}')).toMatchObject({ score: 0.8, verdict: "pass", parseFallback: false });
    expect(parseJudgeVerdict('{"score":0.4}')).toMatchObject({ score: 0.4, verdict: "fail" });
  });

  it("fails closed when the judge output is malformed", () => {
    expect(parseJudgeVerdict("not json")).toMatchObject({ score: 0, verdict: "fail", parseFallback: true });
  });

  it("selects excerpt lines by full expected path instead of an ambiguous basename", () => {
    const answer = [
      "Checkout is handled at src/app/api/checkout/route.ts:18.",
      "Movers authorization is handled at src/app/api/v1/movers/route.ts:70.",
      "Markdown works too: [`route.ts:90`](src/app/api/v1/movers/route.ts#L90).",
    ].join("\n");
    expect(citationLinesForExpectedPath(answer, "src/app/api/v1/movers/route.ts")).toEqual([70, 90]);
    expect(citationLinesForExpectedPath(answer, "src/app/api/checkout/route.ts")).toEqual([18]);
  });
});
