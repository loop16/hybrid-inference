import { describe, expect, it, vi } from "vitest";
import { CodexHybridBridge } from "../src/hosts/codex-bridge.js";
import { codexActivityItem } from "../src/hosts/codex-runner.js";
import type { PortableHybridService } from "../src/portable-service.js";

function fakeService() {
  const telemetry = vi.fn((): {
    sidecarRuns: Array<{ source: string; usage: { total: number } }>;
    localRuns: Array<{ kind: string; localUsage: { total: number }; coverage: { ratio: number } }>;
    localBlockingMs: number;
  } => ({
    sidecarRuns: [],
    localRuns: [],
    localBlockingMs: 0,
  }));
  const value = {
    beginTurn: vi.fn(),
    observeReasoning: vi.fn(),
    finishTurn: vi.fn(),
    telemetry,
    handleOperation: vi.fn(async () => ({ route: "direct", text: "src/auth.ts:7: export const auth = true", details: {} })),
  };
  return { value, service: value as unknown as PortableHybridService };
}

describe("Codex app-server bridge", () => {
  it("opts into the experimental protocol and injects Hybrid tools and instructions", () => {
    const fake = fakeService();
    const bridge = new CodexHybridBridge(fake.service);
    const initialize = bridge.decorateClientMessage({ method: "initialize", id: 1, params: { capabilities: { another: true } } });
    expect(initialize.params).toMatchObject({ capabilities: { another: true, experimentalApi: true } });

    const started = bridge.decorateClientMessage({
      method: "thread/start",
      id: 2,
      params: { developerInstructions: "Keep the response compact.", dynamicTools: [] },
    });
    const params = started.params as { developerInstructions: string; dynamicTools: Array<{ name: string }> };
    expect(params.dynamicTools.map((tool) => tool.name)).toContain("search_project");
    expect(params.dynamicTools.map((tool) => tool.name)).toContain("read_project_spans");
    expect(params.developerInstructions).toContain("Keep the response compact.");
    expect(params.developerInstructions).toContain("Hybrid semantic repository tools");
  });

  it("maps turns, reasoning deltas, and dynamic calls to the portable service", async () => {
    const fake = fakeService();
    const onActivityStarted = vi.fn();
    const onActivityCompleted = vi.fn();
    const bridge = new CodexHybridBridge(fake.service, { localModel: "qwen3.5:9b", onActivityStarted, onActivityCompleted });
    bridge.decorateClientMessage({
      method: "turn/start",
      id: 3,
      params: { threadId: "thread-1", input: [{ type: "text", text: "Trace authentication", text_elements: [] }] },
    });
    expect(fake.value.beginTurn).toHaveBeenCalledWith("thread-1", "Trace authentication");

    await bridge.handleServerMessage({
      method: "item/reasoning/summaryTextDelta",
      params: { threadId: "thread-1", delta: "I should inspect auth." },
    });
    expect(fake.value.observeReasoning).toHaveBeenCalledWith("thread-1", "I should inspect auth.");

    const outcome = await bridge.handleServerMessage({
      method: "item/tool/call",
      id: 60,
      params: { threadId: "thread-1", turnId: "turn-1", callId: "call-1", namespace: null, tool: "search_project", arguments: { query: "auth" } },
    });
    expect(fake.value.handleOperation).toHaveBeenCalledWith("thread-1", {
      name: "search_project",
      arguments: { query: "auth" },
    });
    expect(outcome).toMatchObject({
      handled: true,
      response: { id: 60, result: { success: true } },
    });
    const response = outcome.response?.result as { contentItems: Array<{ text: string }> };
    expect(response.contentItems[0]?.text).toBe("src/auth.ts:7: export const auth = true");
    expect(response.contentItems[0]?.text).not.toContain("HYBRID_STATUS_BLOCK");
    expect(onActivityStarted).toHaveBeenCalledWith(expect.objectContaining({
      id: "hybrid-call-1",
      tool: "search_project",
      displayArguments: { query: "auth" },
      localModel: "qwen3.5:9b",
    }));
    expect(onActivityCompleted).toHaveBeenCalledWith(expect.objectContaining({
      id: "hybrid-call-1",
      route: "direct",
      localTokens: 0,
    }));
  });

  it("shows truthful compact arguments and marks an exhausted call as unsuccessful", async () => {
    const fake = fakeService();
    fake.value.handleOperation.mockResolvedValue({ route: "exhausted", text: "Return the best supported answer now.", details: {} });
    const onActivityStarted = vi.fn();
    const onActivityCompleted = vi.fn();
    const bridge = new CodexHybridBridge(fake.service, { localModel: "qwen3.5:9b", onActivityStarted, onActivityCompleted });
    await bridge.handleServerMessage({
      method: "item/tool/call",
      id: 62,
      params: { threadId: "thread-3", turnId: "turn-3", callId: "call-3", namespace: null, tool: "list_source_files", arguments: { path: "", sortBy: "size" } },
    });
    await bridge.handleServerMessage({
      method: "item/tool/call",
      id: 63,
      params: { threadId: "thread-3", turnId: "turn-3", callId: "call-4", namespace: null, tool: "list_source_files", arguments: { path: ".", sortBy: "size" } },
    });
    const invalidStarted = onActivityStarted.mock.calls[0]?.[0];
    const exhaustedCompleted = onActivityCompleted.mock.calls[1]?.[0];
    expect(invalidStarted).toMatchObject({ displayArguments: { path: "", sortBy: "size" } });
    expect(codexActivityItem(invalidStarted, false)).toMatchObject({
      status: "inProgress",
      arguments: { path: "", sortBy: "size" },
    });
    expect(codexActivityItem(exhaustedCompleted, true)).toMatchObject({
      status: "failed",
      result: null,
      error: { message: expect.stringContaining("limit reached") },
    });
  });

  it("replaces hidden Hybrid dynamic items with the runner's visible lifecycle row", async () => {
    const bridge = new CodexHybridBridge(fakeService().service);
    await expect(bridge.handleServerMessage({
      method: "item/started",
      params: {
        item: { type: "dynamicToolCall", namespace: null, tool: "search_project" },
      },
    })).resolves.toEqual({ handled: true });
    await expect(bridge.handleServerMessage({
      method: "item/started",
      params: {
        item: { type: "dynamicToolCall", namespace: "other", tool: "search_project" },
      },
    })).resolves.toEqual({ handled: false });
  });

  it("returns takeover evidence without duplicating controller status into the transcript", async () => {
    const fake = fakeService();
    fake.value.handleOperation.mockResolvedValue({ route: "takeover", text: "verified evidence", details: {} });
    const bridge = new CodexHybridBridge(fake.service);
    const outcome = await bridge.handleServerMessage({
      method: "item/tool/call",
      id: 61,
      params: { threadId: "thread-2", turnId: "turn-2", callId: "call-2", namespace: null, tool: "search_project", arguments: { query: "auth" } },
    });
    const response = outcome.response?.result as { contentItems: Array<{ text: string }> };
    expect(response.contentItems).toEqual([{ type: "inputText", text: "verified evidence" }]);
  });

  it("passes non-Hybrid server requests through to the TUI", async () => {
    const fake = fakeService();
    const bridge = new CodexHybridBridge(fake.service);
    await expect(bridge.handleServerMessage({
      method: "item/commandExecution/requestApproval",
      id: 9,
      params: { threadId: "thread-1" },
    })).resolves.toEqual({ handled: false });
  });
});
