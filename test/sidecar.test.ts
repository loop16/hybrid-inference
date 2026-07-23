import { describe, expect, it } from "vitest";
import { parseSidecarDecision } from "../src/sidecar.js";

describe("sidecar decision parser", () => {
  it("accepts a takeover JSON object embedded in model text", () => {
    expect(parseSidecarDecision('prefix {"action":"takeover","reason":"broad search","objective":"Trace auth"}', "fallback")).toEqual({
      action: "takeover",
      reason: "broad search",
      objective: "Trace auth",
      parseFallback: false,
    });
  });

  it("fails open when the local arbiter output is malformed", () => {
    expect(parseSidecarDecision("not json", "fallback")).toMatchObject({
      action: "allow",
      objective: "fallback",
      parseFallback: true,
    });
  });

  it("replaces an echoed schema placeholder with the real request", () => {
    expect(parseSidecarDecision('{"action":"takeover","reason":"broad","objective":"complete takeover objective"}', "Trace OHLCV")).toMatchObject({
      action: "takeover",
      objective: "Trace OHLCV",
      parseFallback: false,
    });
  });
});
