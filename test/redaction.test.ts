import { describe, expect, it } from "vitest";
import { redactSensitiveData, redactSensitiveText } from "../src/redaction.js";

describe("secret redaction", () => {
  it("redacts JSON, assignments, query parameters, and known token shapes", () => {
    const result = redactSensitiveText([
      '12: {"client_secret": "GOCSPX-real-looking-value"}',
      "13: const apiKey = 'sk-live-looking-value-1234567890';",
      "14: const authSecret = process.env.AUTH_SECRET;",
      "15: https://example.test/callback?access_token=abcdef1234567890",
      "16: github_pat_abcdefghijklmnopqrstuvwxyz123456",
    ].join("\n"));
    expect(result.text).not.toContain("GOCSPX-real-looking-value");
    expect(result.text).not.toContain("sk-live-looking-value-1234567890");
    expect(result.text).not.toContain("abcdef1234567890");
    expect(result.text).not.toContain("github_pat_abcdefghijklmnopqrstuvwxyz123456");
    expect(result.text).toContain('"client_secret": "[REDACTED]"');
    expect(result.text).toContain("process.env.AUTH_SECRET");
    expect(result.redactions).toBe(4);
  });

  it("redacts private-key bodies but preserves their structural markers", () => {
    const result = redactSensitiveText([
      "-----BEGIN PRIVATE KEY-----",
      "very-sensitive-key-material",
      "-----END PRIVATE KEY-----",
    ].join("\n"));
    expect(result.text).toContain("-----BEGIN PRIVATE KEY-----");
    expect(result.text).toContain("[REDACTED]");
    expect(result.text).not.toContain("very-sensitive-key-material");
  });

  it("redacts sensitive object properties before artifact serialization", () => {
    expect(redactSensitiveData({ clientSecret: "literal-value", nested: { safe: "client_secret = 'hidden-value'" } })).toEqual({
      clientSecret: "[REDACTED]",
      nested: { safe: "client_secret = '[REDACTED]'" },
    });
  });
});
