import path from "node:path";
import os from "node:os";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { executeRepositoryOperation, normalizeProjectPath, prioritizeSearchMatches, resolveProjectFile } from "../src/repository-tools.js";

describe("repository file resolution", () => {
  it("treats a leading slash as project-root-relative", async () => {
    await expect(resolveProjectFile(process.cwd(), "/package.json")).resolves.toBe(path.join(process.cwd(), "package.json"));
  });

  it("normalizes a full project path for direct frontier calls", () => {
    expect(normalizeProjectPath(process.cwd(), path.join(process.cwd(), "src", "worker.ts"))).toBe("src/worker.ts");
    expect(normalizeProjectPath(process.cwd(), process.cwd())).toBe(".");
  });

  it("does not allow host-absolute paths or parent traversal to escape", async () => {
    await expect(resolveProjectFile(process.cwd(), "/etc/passwd")).rejects.toThrow();
    await expect(resolveProjectFile(process.cwd(), "../package.json")).rejects.toThrow(/parent traversal/);
  });

  it("blocks direct reads of harness, agent, dependency, and generated state", async () => {
    await expect(resolveProjectFile(process.cwd(), ".hybrid/artifacts/example.json")).rejects.toThrow(/excluded/);
    await expect(resolveProjectFile(process.cwd(), ".claude/worktrees/agent/src/file.ts")).rejects.toThrow(/excluded/);
    await expect(resolveProjectFile(process.cwd(), ".next/server/app.js")).rejects.toThrow(/excluded/);
    await expect(resolveProjectFile(process.cwd(), ".next_dev_reset/server/app.js")).rejects.toThrow(/excluded/);
  });

  it("prioritizes source files whose paths match the search concepts", () => {
    const result = prioritizeSearchMatches([
      "./src/app/page.tsx:4: auth()",
      "./backend/helper.py:8: auth token",
      "./src/app/api/auth/route.ts:2: auth handler",
      "./src/auth.ts:9: NextAuth({",
    ].join("\n"), "auth|login|session");
    expect(result.split("\n")[0]).toContain("src/auth.ts:9");
  });

  it("treats a central auth file as a path match for NextAuth", () => {
    const result = prioritizeSearchMatches([
      "./src/app/api/auth/route.ts:2: import handlers",
      "./src/auth.ts:9: NextAuth({",
      "./deep/components/login.tsx:4: next-auth/react",
    ].join("\n"), "NextAuth|callback|paid");
    expect(result.split("\n")[0]).toContain("src/auth.ts:9");
  });

  it("reads independent exact spans in one guarded operation", async () => {
    const result = await executeRepositoryOperation({ cwd: process.cwd(), maxOutputBytes: 4_096 }, {
      name: "read_project_spans",
      arguments: { spans: [
        { path: "src/controller.ts", startLine: 1, endLine: 2 },
        { path: "src/evidence.ts", startLine: 1, endLine: 2 },
      ] },
    });
    expect(result.text).toContain("src/controller.ts:1-2");
    expect(result.text).toContain("src/evidence.ts:1-2");
  });

  it("finds named definitions without requiring the model to construct a regex", async () => {
    const result = await executeRepositoryOperation({ cwd: process.cwd(), maxOutputBytes: 4_096 }, {
      name: "search_symbols",
      arguments: { symbol: "buildEvidencePlan", path: "src" },
    });
    expect(result.text).toContain("src/controller.ts");
    expect(result.text).toContain("buildEvidencePlan");
  });

  it("lists source files ranked by path concepts", async () => {
    const result = await executeRepositoryOperation({ cwd: process.cwd(), maxOutputBytes: 2_048 }, {
      name: "list_source_files",
      arguments: { query: "evidence" },
    });
    expect(result.text.split("\n").slice(0, 6).some((line) => line.endsWith("\tsrc/evidence.ts"))).toBe(true);
  });

  it("lists exact file sizes largest-first in one operation", async () => {
    const fixture = await mkdtemp(path.join(os.tmpdir(), "hybrid-repository-sizes-"));
    try {
      await Promise.all([
        writeFile(path.join(fixture, "small.ts"), "x\n"),
        writeFile(path.join(fixture, "largest.ts"), "const largest = 'exact bytes';\n"),
      ]);
      const result = await executeRepositoryOperation({ cwd: fixture, maxOutputBytes: 4_096 }, {
        name: "list_source_files",
        arguments: { path: ".", sortBy: "size" },
      });
      expect(result.text.split("\n")).toEqual([
        "bytes\tpath",
        "31\tlargest.ts",
        "2\tsmall.ts",
      ]);
      expect(result.details).toMatchObject({ sortBy: "size", columns: ["bytes", "path"] });
    } finally {
      await rm(fixture, { recursive: true, force: true });
    }
  });

  it("does not count a trailing newline as an extra source line", async () => {
    const fixture = await mkdtemp(path.join(os.tmpdir(), "hybrid-repository-lines-"));
    try {
      await writeFile(path.join(fixture, "three.ts"), "one\ntwo\nthree\n");
      const result = await executeRepositoryOperation({ cwd: fixture, maxOutputBytes: 4_096 }, {
        name: "read_project_files",
        arguments: { paths: ["three.ts"], startLine: 1, endLine: 10 },
      });
      expect(result.text).toContain("three.ts:1-3");
      expect(result.text).not.toContain("4: ");
    } finally {
      await rm(fixture, { recursive: true, force: true });
    }
  });

  it("keeps mandatory exclusions after a caller-supplied catch-all glob", async () => {
    const fixture = await mkdtemp(path.join(os.tmpdir(), "hybrid-repository-tools-"));
    try {
      await Promise.all([
        mkdir(path.join(fixture, "src"), { recursive: true }),
        mkdir(path.join(fixture, ".hybrid", "artifacts"), { recursive: true }),
        mkdir(path.join(fixture, ".claude", "worktrees", "agent-a", "src"), { recursive: true }),
        mkdir(path.join(fixture, ".next", "server"), { recursive: true }),
        mkdir(path.join(fixture, "ignored-source"), { recursive: true }),
        mkdir(path.join(fixture, "scoped", "src"), { recursive: true }),
        mkdir(path.join(fixture, "data"), { recursive: true }),
      ]);
      await Promise.all([
        writeFile(path.join(fixture, ".gitignore"), "ignored-source/\n"),
        writeFile(path.join(fixture, "src", "visible.ts"), "const boundaryNeedle = true;\n"),
        writeFile(path.join(fixture, "ignored-source", "visible-too.ts"), "const boundaryNeedle = 'ignored but in workspace';\n"),
        writeFile(path.join(fixture, ".hybrid", "artifacts", "leak.json"), "boundaryNeedle\n"),
        writeFile(path.join(fixture, ".claude", "worktrees", "agent-a", "src", "duplicate.ts"), "boundaryNeedle\n"),
        writeFile(path.join(fixture, ".next", "server", "generated.js"), "boundaryNeedle\n"),
        writeFile(path.join(fixture, "scoped", "src", "auth.ts"), "const scopedNeedle = 'auth';\n"),
        writeFile(path.join(fixture, "scoped", "middleware.ts"), "const scopedNeedle = 'middleware';\n"),
        writeFile(path.join(fixture, "data", "large.csv"), "boundaryNeedle,generated-data\n"),
      ]);
      const result = await executeRepositoryOperation({ cwd: fixture, maxOutputBytes: 4_096 }, {
        name: "search_project",
        arguments: { query: "boundaryNeedle", glob: "**/*" },
      });
      expect(result.text).toContain("src/visible.ts:1");
      expect(result.text).toContain("ignored-source/visible-too.ts:1");
      expect(result.text).not.toContain(".hybrid");
      expect(result.text).not.toContain(".claude");
      expect(result.text).not.toContain(".next");
      expect(result.text).not.toContain("large.csv");

      const scoped = await executeRepositoryOperation({ cwd: fixture, maxOutputBytes: 4_096 }, {
        name: "search_project",
        arguments: { query: "scopedNeedle", path: "scoped", glob: "{src/auth.ts,middleware.ts}" },
      });
      expect(scoped.text).toContain("scoped/src/auth.ts:1");
      expect(scoped.text).toContain("scoped/middleware.ts:1");
    } finally {
      await rm(fixture, { recursive: true, force: true });
    }
  });

  it("redacts sensitive values from numbered repository reads", async () => {
    const fixture = await mkdtemp(path.join(os.tmpdir(), "hybrid-repository-redaction-"));
    try {
      await writeFile(path.join(fixture, "oauth.json"), '{"client_secret":"GOCSPX-sensitive-literal"}\n');
      const result = await executeRepositoryOperation({ cwd: fixture, maxOutputBytes: 4_096 }, {
        name: "read_project_files",
        arguments: { paths: ["oauth.json"] },
      });
      expect(result.text).toContain('"client_secret":"[REDACTED]"');
      expect(result.text).not.toContain("GOCSPX-sensitive-literal");
      expect(result.details).toMatchObject({ redactions: 1 });
    } finally {
      await rm(fixture, { recursive: true, force: true });
    }
  });
});
