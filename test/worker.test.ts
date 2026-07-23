import { describe, expect, it } from "vitest";
import { buildEvidenceDigest } from "../src/worker.js";

describe("worker evidence digest", () => {
  it("keeps line-addressable evidence diverse across query concepts", () => {
    const messages = [
      { role: "assistant", content: [{ type: "toolCall", name: "search_project", arguments: { query: "auth|login|middleware" } }] },
      { role: "toolResult", content: [{ type: "text", text: [
        "./src/auth.ts:9: NextAuth({",
        "./src/login.tsx:25: signIn(credentials)",
        "./middleware.ts:33: getToken({ req })",
      ].join("\n") }] },
    ];
    const digest = buildEvidenceDigest(messages, 500);
    expect(digest).toContain("src/auth.ts:9");
    expect(digest).toContain("src/login.tsx:25");
    expect(digest).toContain("middleware.ts:33");
  });

  it("prioritizes lines whose text matches a query term even when the path does not", () => {
    const messages = [
      { role: "assistant", content: [{ type: "toolCall", name: "search_project", arguments: { query: "stripe" } }] },
      { role: "toolResult", content: [{ type: "text", text: [
        "./src/unrelated-a.ts:1: const a = 1",
        "./src/unrelated-b.ts:2: const b = 2",
        "./src/billing.ts:14: const stripe = new Stripe(key)",
      ].join("\n") }] },
    ];
    const digest = buildEvidenceDigest(messages, 60);
    expect(digest).toContain("src/billing.ts:14");
  });
});
