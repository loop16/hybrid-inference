import { describe, expect, it } from "vitest";
import { localModelsConfig, parseModelRef } from "../src/config.js";

describe("parseModelRef", () => {
  it("keeps slashes inside the model id", () => {
    expect(parseModelRef("local/org/model")).toEqual({ provider: "local", id: "org/model" });
  });

  it("rejects incomplete references", () => {
    expect(() => parseModelRef("gpt-5")).toThrow(/provider\/model/);
  });
});

describe("localModelsConfig", () => {
  it("registers the configured local endpoint without a billable cost", () => {
    const result = localModelsConfig({
      version: 1,
      cwd: "/repo",
      stateDir: "/repo/.hybrid",
      frontier: { model: "openai-codex/user-selected-model", thinking: "medium" },
      local: {
        model: "ollama/gemma4:26b",
        thinking: "low",
        ollamaHost: "http://127.0.0.1:11434",
        contextWindow: 32768,
        maxOutputTokens: 4096,
        nativeContextWindow: 262144,
        capabilities: ["completion", "tools", "thinking"],
      },
      sidecar: {
        interruptionMode: "tool-boundary",
        decisionTimeoutMilliseconds: 3000,
        minimumReasoningCharacters: 1,
      },
      worker: {
        contextMode: "fresh-per-delegation",
        timeoutSeconds: 120,
        maxDelegationsPerTurn: 1,
        maxFollowUpDelegations: 1,
        maxCommands: 20,
        commandOutputBytes: 32768,
        maxResultChars: 8000,
        compactionReserveTokens: 8192,
        compactionKeepRecentTokens: 8192,
      },
    }) as any;

    expect(result.providers.ollama.baseUrl).toBe("http://127.0.0.1:11434/v1");
    expect(result.providers.ollama.models[0].id).toBe("gemma4:26b");
    expect(result.providers.ollama.models[0].contextWindow).toBe(32768);
    expect(result.providers.ollama.compat.supportsReasoningEffort).toBe(true);
    expect(result.providers.ollama.models[0].thinkingLevelMap.off).toBe("none");
    expect(result.providers.ollama.models[0].cost.input).toBe(0);
  });
});
