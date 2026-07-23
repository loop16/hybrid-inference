import type { AssistantMessage } from "@earendil-works/pi-ai";

export interface UsageSummary {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
}

export function assistantText(message: AssistantMessage): string {
  return message.content
    .filter((part): part is Extract<typeof part, { type: "text" }> => part.type === "text")
    .map((part) => part.text)
    .join("");
}

export function lastAssistantText(messages: readonly unknown[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const candidate = messages[index] as Partial<AssistantMessage> | undefined;
    if (candidate?.role === "assistant" && Array.isArray(candidate.content)) {
      return assistantText(candidate as AssistantMessage);
    }
  }
  return "";
}

export function lastAssistantOutcome(messages: readonly unknown[]): { stopReason: string | undefined; text: string } | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const candidate = messages[index] as Partial<AssistantMessage> | undefined;
    if (candidate?.role === "assistant" && Array.isArray(candidate.content)) {
      return {
        stopReason: typeof candidate.stopReason === "string" ? candidate.stopReason : undefined,
        text: assistantText(candidate as AssistantMessage),
      };
    }
  }
  return undefined;
}

export function usageSummary(messages: readonly unknown[]): UsageSummary {
  const result = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  for (const value of messages) {
    const message = value as Partial<AssistantMessage>;
    if (message.role !== "assistant" || message.usage === undefined) continue;
    result.input += message.usage.input;
    result.output += message.usage.output;
    result.cacheRead += message.usage.cacheRead;
    result.cacheWrite += message.usage.cacheWrite;
    result.total += message.usage.totalTokens;
  }
  return result;
}

export function truncateText(value: string, maxChars: number): { text: string; truncated: boolean } {
  if (value.length <= maxChars) return { text: value, truncated: false };
  return {
    text: `${value.slice(0, maxChars)}\n\n[Result truncated; use get_local_artifact for the full worker transcript.]`,
    truncated: true,
  };
}
