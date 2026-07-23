import { describe, expect, it } from "vitest";
import { REPOSITORY_TOOL_NAMES, REPOSITORY_TOOL_SPECS, parseRepositoryOperation } from "../src/repository-contract.js";

describe("portable repository contract", () => {
  it("publishes one JSON schema for every semantic operation", () => {
    expect(REPOSITORY_TOOL_SPECS.map((spec) => spec.name)).toEqual(REPOSITORY_TOOL_NAMES);
    expect(REPOSITORY_TOOL_SPECS.every((spec) => spec.inputSchema.additionalProperties === false)).toBe(true);
  });

  it("parses host tool arguments into the existing repository union", () => {
    expect(parseRepositoryOperation("search_project", { query: "auth|session", path: "src" })).toEqual({
      name: "search_project",
      arguments: { query: "auth|session", path: "src" },
    });
    expect(parseRepositoryOperation("read_project_spans", {
      spans: [{ path: "src/auth.ts", startLine: 4, endLine: 12 }],
    })).toEqual({
      name: "read_project_spans",
      arguments: { spans: [{ path: "src/auth.ts", startLine: 4, endLine: 12 }] },
    });
    expect(parseRepositoryOperation("list_source_files", { path: ".", sortBy: "size" })).toEqual({
      name: "list_source_files",
      arguments: { path: ".", sortBy: "size" },
    });
  });

  it("rejects malformed or unknown host operations before filesystem access", () => {
    expect(() => parseRepositoryOperation("search_project", { query: "" })).toThrow(/non-empty/);
    expect(() => parseRepositoryOperation("read_project_files", { paths: [] })).toThrow(/one to ten/);
    expect(() => parseRepositoryOperation("list_source_files", { sortBy: "newest" })).toThrow(/path or size/);
    expect(() => parseRepositoryOperation("shell", { command: "pwd" })).toThrow(/Unknown Hybrid/);
  });
});
