import { describe, expect, it } from "vitest";
import { runReadOnlyCommand, validateReadOnlyCommand } from "../src/command-policy.js";

describe("read-only command policy", () => {
  it("allows bounded repository searches", () => {
    expect(validateReadOnlyCommand({ program: "rg", args: ["-n", "TODO", "src"] })).toBeUndefined();
    expect(validateReadOnlyCommand({ program: "git", args: ["status", "--short"] })).toBeUndefined();
  });

  it("rejects shells, mutating git commands, preprocessors, and path escape", () => {
    expect(validateReadOnlyCommand({ program: "bash", args: ["-lc", "pwd"] })).toMatch(/allowlist/);
    expect(validateReadOnlyCommand({ program: "git", args: ["checkout", "main"] })).toMatch(/subcommand/);
    expect(validateReadOnlyCommand({ program: "rg", args: ["--pre", "sh", "pattern"] })).toMatch(/preprocessor/);
    expect(validateReadOnlyCommand({ program: "sed", args: ["-n", "1,10p", "../secret"] })).toMatch(/traversal/);
  });

  it("executes without a shell", async () => {
    const result = await runReadOnlyCommand({ program: "pwd", args: [] }, process.cwd());
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe(process.cwd());
  });
});
