import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { directCacheKey, readDirectCache, writeDirectCache } from "../src/direct-cache.js";
import type { HarnessConfig } from "../src/config.js";

function configFor(stateDir: string, overrides: Partial<HarnessConfig["frontier"]> = {}): HarnessConfig {
  return {
    version: 1,
    cwd: process.cwd(),
    stateDir,
    frontier: { model: "openai-codex/gpt-5.6-sol", thinking: "medium", ...overrides },
    local: {
      model: "ollama/qwen3.5:9b",
      thinking: "off",
      ollamaHost: "http://127.0.0.1:11434",
      contextWindow: 16_384,
      maxOutputTokens: 768,
      nativeContextWindow: 262_144,
      capabilities: ["tools"],
    },
    sidecar: { interruptionMode: "tool-boundary", decisionTimeoutMilliseconds: 3_000, minimumReasoningCharacters: 1 },
    worker: {
      contextMode: "fresh-per-delegation",
      timeoutSeconds: 90,
      maxDelegationsPerTurn: 1,
      maxFollowUpDelegations: 1,
      maxCommands: 2,
      commandOutputBytes: 8_192,
      maxResultChars: 2_000,
      compactionReserveTokens: 2_048,
      compactionKeepRecentTokens: 4_096,
    },
  };
}

describe("direct baseline cache", () => {
  it("round-trips a stored control result", async () => {
    const stateDir = await mkdtemp(path.join(os.tmpdir(), "hybrid-direct-cache-"));
    try {
      const config = configFor(stateDir);
      const key = await directCacheKey(config, "Trace authentication.");
      expect(await readDirectCache(config, key)).toBeUndefined();
      await writeDirectCache(config, key, { status: "completed", answer: "src/auth.ts:9" });
      expect(await readDirectCache(config, key)).toMatchObject({ status: "completed" });
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  it("changes the key when any control input changes", async () => {
    const stateDir = await mkdtemp(path.join(os.tmpdir(), "hybrid-direct-cache-"));
    try {
      const base = configFor(stateDir);
      const key = await directCacheKey(base, "Trace authentication.");
      expect(await directCacheKey(base, "Trace authentication.")).toBe(key);
      expect(await directCacheKey(base, "Trace billing.")).not.toBe(key);
      expect(await directCacheKey(configFor(stateDir, { thinking: "high" }), "Trace authentication.")).not.toBe(key);
      expect(await directCacheKey(configFor(stateDir, { model: "openai-codex/other" }), "Trace authentication.")).not.toBe(key);
      const widerBudget = { ...base, worker: { ...base.worker, maxCommands: 6 } };
      expect(await directCacheKey(widerBudget, "Trace authentication.")).not.toBe(key);
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });
});
