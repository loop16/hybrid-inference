import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { Type } from "typebox";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { runReadOnlyCommand } from "./command-policy.js";
import { redactSensitiveData, redactSensitiveText } from "./redaction.js";
import { REPOSITORY_TOOL_NAMES, type RepositoryOperation } from "./repository-contract.js";

export type { RepositoryOperation } from "./repository-contract.js";

export interface RepositoryToolOptions {
  cwd: string;
  maxOperations: number;
  maxOutputBytes: number;
  beforeOperation?: () => void;
  interceptOperation?: (operation: RepositoryOperation, signal?: AbortSignal) => Promise<{ text: string; details?: unknown } | undefined>;
}

export interface RepositoryOperationResult {
  text: string;
  details?: unknown;
}

const EXCLUDED_DIRECTORY_NAMES = new Set([
  ".git", ".hybrid", ".claude", ".codex", ".next", ".turbo", ".cache", ".venv", ".vercel",
  "node_modules", "dist", "build", "coverage", "venv", "__pycache__",
]);

const MANDATORY_RG_EXCLUSIONS = [
  ...[...EXCLUDED_DIRECTORY_NAMES].map((name) => `!**/${name}/**`),
  "!**/.next*/**",
  "!**/*.{csv,log,jsonl,ndjson,parquet,arrow,feather,sqlite,sqlite3,db,zip,tar,gz,bz2,xz,7z}",
];

function normalizeUserGlob(glob: string): string {
  const normalized = glob.replace(/^\.\//, "");
  if (normalized.startsWith("!") || normalized.startsWith("**/")) return normalized;
  return `**/${normalized}`;
}

export function isExcludedProjectPath(requestedPath: string): boolean {
  const normalized = requestedPath.replaceAll("\\", "/").replace(/^\.\//, "");
  return normalized.split("/").some((segment) => EXCLUDED_DIRECTORY_NAMES.has(segment) || segment.startsWith(".next"));
}

function boundedText(value: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length <= maxBytes) return { text: value, truncated: false };
  return { text: bytes.subarray(0, maxBytes).toString("utf8"), truncated: true };
}

export function prioritizeSearchMatches(value: string, query: string): string {
  const codeExtension = /\.(?:[cm]?[jt]sx?|py|rb|rs|go|java|kt|kts|swift|cs|cpp|cc|c|h|hpp|php|vue|svelte|sh|zsh|fish|sql|prisma|graphql|ya?ml|toml|json):\d+:/i;
  const documentation = /\.(?:md|mdx|txt|rst):\d+:/i;
  const pathTerms = query.toLowerCase().split(/[^a-z0-9_-]+/).filter((term) => term.length >= 3);
  return value.split(/\r?\n/).filter(Boolean).sort((left, right) => {
    const rank = (line: string) => {
      const filePath = line.split(":", 1)[0]?.toLowerCase() ?? "";
      const baseName = path.basename(filePath).replace(/\.[^.]+$/, "");
      const exactIndex = pathTerms.findIndex((term) => term === baseName
        || (baseName.length >= 4 && (term.endsWith(baseName) || baseName.endsWith(term))));
      if (codeExtension.test(line) && exactIndex >= 0) return exactIndex;
      const pathIndex = pathTerms.findIndex((term) => filePath.includes(term));
      if (codeExtension.test(line) && pathIndex >= 0) return 20 + pathIndex;
      if (codeExtension.test(line)) return 100 + Math.min(20, filePath.split("/").length);
      if (documentation.test(line)) return 300;
      return 200;
    };
    return rank(left) - rank(right) || left.localeCompare(right);
  }).join("\n");
}

export function normalizeProjectPath(cwd: string, requestedPath: string): string {
  const projectRoot = path.resolve(cwd);
  const resolvedRequest = path.resolve(requestedPath);
  let normalized = requestedPath;
  if (path.isAbsolute(requestedPath)) {
    normalized = resolvedRequest === projectRoot || resolvedRequest.startsWith(`${projectRoot}${path.sep}`)
      ? path.relative(projectRoot, resolvedRequest) || "."
      : requestedPath.replace(/^\/+/, "");
  }
  if (normalized.length === 0 || normalized.startsWith("~") || normalized.split(/[\\/]/).includes("..")) {
    throw new Error("path must be a non-empty project-relative path without parent traversal.");
  }
  if (isExcludedProjectPath(normalized)) {
    throw new Error("path targets excluded harness, agent, dependency, or generated state.");
  }
  return normalized;
}

export async function resolveProjectFile(cwd: string, relativePath: string): Promise<string> {
  const normalized = normalizeProjectPath(cwd, relativePath);
  const [projectRoot, target] = await Promise.all([realpath(cwd), realpath(path.resolve(cwd, normalized))]);
  if (target !== projectRoot && !target.startsWith(`${projectRoot}${path.sep}`)) {
    throw new Error("path resolves outside the project.");
  }
  return target;
}

async function executeSearch(
  options: Pick<RepositoryToolOptions, "cwd" | "maxOutputBytes">,
  params: Extract<RepositoryOperation, { name: "search_project" }>["arguments"],
  signal?: AbortSignal,
): Promise<RepositoryOperationResult> {
  const query = params.query.replace(/\s+OR\s+/gi, "|");
  const args = [
    "-n", "--ignore-case", "--max-count", "6", "--sort", "path", "--color", "never", "--hidden", "--no-ignore",
    ...(params.glob ? ["--glob", normalizeUserGlob(params.glob)] : []),
    ...MANDATORY_RG_EXCLUSIONS.flatMap((glob) => ["--glob", glob]),
    "--glob", "!**/*lock*",
    "--", query, normalizeProjectPath(options.cwd, params.path ?? "."),
  ];
  const outputLimit = Math.min(options.maxOutputBytes, 6_144);
  // Collect enough of rg's sorted stream to let the path-aware ranker see
  // central source files even when an earlier directory has many matches.
  // Only the small, ranked `outputLimit` payload is exposed to the model.
  const result = await runReadOnlyCommand({ program: "rg", args }, options.cwd, signal, 20_000, 1_048_576);
  const prioritized = boundedText(prioritizeSearchMatches(result.stdout, query), outputLimit);
  const text = prioritized.text.length > 0 ? prioritized.text : `<no matches>${result.stderr ? `\n${result.stderr}` : ""}`;
  return {
    text,
    details: {
      exitCode: result.exitCode,
      truncated: result.truncated || prioritized.truncated,
      timedOut: result.timedOut,
      stderr: result.stderr,
    },
  };
}

async function readSpan(cwd: string, requestedPath: string, startLine: number, endLine: number, maxBytes: number): Promise<string> {
  const target = await resolveProjectFile(cwd, requestedPath);
  const source = await readFile(target, "utf8");
  if (source.includes("\0")) throw new Error("binary file");
  const lines = source.length === 0 ? [] : source.split(/\r?\n/);
  if (lines.at(-1) === "" && /\r?\n$/.test(source)) lines.pop();
  const end = Math.min(lines.length, endLine, startLine + 249);
  const numbered = lines.slice(startLine - 1, end).map((line, index) => `${startLine + index}: ${line}`).join("\n");
  const fileOutput = boundedText(`${requestedPath}:${startLine}-${end}\n${numbered}`, maxBytes);
  return `${fileOutput.truncated ? "(file excerpt truncated)\n" : ""}${fileOutput.text}`;
}

async function executeReadFiles(
  options: Pick<RepositoryToolOptions, "cwd" | "maxOutputBytes">,
  params: Extract<RepositoryOperation, { name: "read_project_files" }>["arguments"],
): Promise<RepositoryOperationResult> {
  const start = params.startLine ?? 1;
  const requestedEnd = params.endLine ?? start + 159;
  if (requestedEnd < start) throw new Error("endLine must be greater than or equal to startLine.");
  const sections: string[] = [];
  const bytesPerFile = Math.max(1_024, Math.floor(options.maxOutputBytes / params.paths.length));
  for (const requestedPath of params.paths) {
    try {
      sections.push(await readSpan(options.cwd, requestedPath, start, requestedEnd, bytesPerFile));
    } catch (error) {
      sections.push(`${requestedPath}: <read failed: ${error instanceof Error ? error.message : String(error)}>`);
    }
  }
  const bounded = boundedText(sections.join("\n\n"), options.maxOutputBytes);
  return {
    text: `${bounded.truncated ? "(combined output truncated)\n" : ""}${bounded.text}`,
    details: { paths: params.paths, startLine: start, endLine: requestedEnd, truncated: bounded.truncated },
  };
}

async function executeReadSpans(
  options: Pick<RepositoryToolOptions, "cwd" | "maxOutputBytes">,
  params: Extract<RepositoryOperation, { name: "read_project_spans" }>["arguments"],
): Promise<RepositoryOperationResult> {
  const sections: string[] = [];
  const bytesPerSpan = Math.max(768, Math.floor(options.maxOutputBytes / params.spans.length));
  for (const span of params.spans) {
    if (span.endLine < span.startLine) throw new Error("Each endLine must be greater than or equal to startLine.");
    try {
      sections.push(await readSpan(options.cwd, span.path, span.startLine, span.endLine, bytesPerSpan));
    } catch (error) {
      sections.push(`${span.path}: <read failed: ${error instanceof Error ? error.message : String(error)}>`);
    }
  }
  const bounded = boundedText(sections.join("\n\n"), options.maxOutputBytes);
  return {
    text: `${bounded.truncated ? "(combined output truncated)\n" : ""}${bounded.text}`,
    details: { spans: params.spans, truncated: bounded.truncated },
  };
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function executeListSourceFiles(
  options: Pick<RepositoryToolOptions, "cwd" | "maxOutputBytes">,
  params: Extract<RepositoryOperation, { name: "list_source_files" }>["arguments"],
  signal?: AbortSignal,
): Promise<RepositoryOperationResult> {
  const args = [
    "--files", "--hidden", "--no-ignore",
    ...MANDATORY_RG_EXCLUSIONS.flatMap((glob) => ["--glob", glob]),
    normalizeProjectPath(options.cwd, params.path ?? "."),
  ];
  const result = await runReadOnlyCommand({ program: "rg", args }, options.cwd, signal, 20_000, 524_288);
  const sourceExtension = /(?:\.(?:[cm]?[jt]sx?|py|rb|rs|go|java|kt|kts|swift|cs|cpp|cc|c|h|hpp|php|vue|svelte|sh|sql|prisma|graphql|ya?ml|toml|json)|(?:^|\/)(?:makefile|dockerfile))$/i;
  const queryTerms = (params.query?.toLowerCase().match(/[a-z0-9_-]{2,}/g) ?? []);
  const files = result.stdout.split(/\r?\n/).map((file) => file.replace(/^\.\//, "")).filter((file) => sourceExtension.test(file));
  const entries = (await Promise.all(files.map(async (file) => {
    try {
      return { file, bytes: (await stat(path.resolve(options.cwd, file))).size };
    } catch {
      return undefined;
    }
  }))).filter((entry): entry is { file: string; bytes: number } => entry !== undefined);
  entries.sort((left, right) => {
    if (params.sortBy === "size") return right.bytes - left.bytes || left.file.localeCompare(right.file);
    const score = (file: string) => queryTerms.reduce((total, term) => total + (file.toLowerCase().includes(term) ? 1 : 0), 0);
    return score(right.file) - score(left.file)
      || left.file.split("/").length - right.file.split("/").length
      || left.file.localeCompare(right.file);
  });
  const bounded = boundedText(["bytes\tpath", ...entries.map((entry) => `${entry.bytes}\t${entry.file}`)].join("\n"), options.maxOutputBytes);
  return {
    text: bounded.text,
    details: { files: entries.length, query: params.query ?? "", sortBy: params.sortBy ?? "path", columns: ["bytes", "path"], truncated: bounded.truncated },
  };
}

export async function executeRepositoryOperation(
  options: Pick<RepositoryToolOptions, "cwd" | "maxOutputBytes">,
  operation: RepositoryOperation,
  signal?: AbortSignal,
): Promise<RepositoryOperationResult> {
  let result: RepositoryOperationResult;
  if (operation.name === "search_project") result = await executeSearch(options, operation.arguments, signal);
  else if (operation.name === "search_symbols") {
    const symbol = escapeRegex(operation.arguments.symbol);
    result = await executeSearch(options, {
      query: `(?:function|class|interface|type|enum|const|let|var|def|func|struct)\\s+${symbol}\\b|\\b${symbol}\\s*(?::|=|\\()`,
      ...(operation.arguments.path === undefined ? {} : { path: operation.arguments.path }),
      ...(operation.arguments.glob === undefined ? {} : { glob: operation.arguments.glob }),
    }, signal);
  } else if (operation.name === "find_references") {
    result = await executeSearch(options, {
      query: `\\b${escapeRegex(operation.arguments.symbol)}\\b`,
      ...(operation.arguments.path === undefined ? {} : { path: operation.arguments.path }),
      ...(operation.arguments.glob === undefined ? {} : { glob: operation.arguments.glob }),
    }, signal);
  } else if (operation.name === "trace_imports") {
    result = await executeSearch(options, {
      query: "^(?:\\s*(?:import|export)\\b.*|\\s*from\\s+.*\\s+import\\b.*|.*\\brequire\\s*\\(|\\s*(?:use|mod)\\s+)",
      path: operation.arguments.path,
    }, signal);
  } else if (operation.name === "list_source_files") result = await executeListSourceFiles(options, operation.arguments, signal);
  else if (operation.name === "read_project_files") result = await executeReadFiles(options, operation.arguments);
  else result = await executeReadSpans(options, operation.arguments);

  const redacted = redactSensitiveText(result.text);
  const baseDetails = typeof result.details === "object" && result.details !== null && !Array.isArray(result.details)
    ? result.details as Record<string, unknown>
    : { operationDetails: result.details };
  return {
    text: redacted.text,
    details: redactSensitiveData({
      ...baseDetails,
      outputCharacters: redacted.text.length,
      redactions: redacted.redactions,
    }),
  };
}

export function createRepositoryTools(options: RepositoryToolOptions) {
  let operations = 0;

  const reserveOperation = () => {
    if (operations >= options.maxOperations) return false;
    options.beforeOperation?.();
    operations += 1;
    return true;
  };

  const exhausted = () => ({
    content: [{ type: "text" as const, text: `Repository-operation budget exhausted (${options.maxOperations}). Return the best supported answer now.` }],
    details: { budgetExhausted: true },
  });

  const searchTool = defineTool({
    name: "search_project",
    label: "Search project text",
    description: "Search project text with one ripgrep regex. Returns bounded path:line:content matches; combine alternatives such as auth|login|signup in this single discovery call.",
    promptSnippet: "Find line-addressable project matches with one combined text search.",
    parameters: Type.Object({
      query: Type.String({ description: "A ripgrep regex. Use | to combine related terms in one search." }),
      path: Type.Optional(Type.String({ description: "Optional project-relative file or directory; defaults to the project root." })),
      glob: Type.Optional(Type.String({ description: "Optional file glob, for example **/*.{ts,tsx}." })),
    }),
    executionMode: "sequential" as const,
    async execute(_toolCallId, params, signal) {
      if (!reserveOperation()) return exhausted();
      const intercepted = await options.interceptOperation?.({ name: "search_project", arguments: params }, signal);
      if (intercepted !== undefined) {
        return { content: [{ type: "text" as const, text: intercepted.text }], details: { budgetExhausted: false, intercepted: true, result: intercepted.details } };
      }
      const result = await executeRepositoryOperation(options, { name: "search_project", arguments: params }, signal);
      return { content: [{ type: "text" as const, text: result.text }], details: { budgetExhausted: false, result: result.details } };
    },
  });

  const readTool = defineTool({
    name: "read_project_files",
    label: "Read project files",
    description: "Read numbered lines from up to ten project-relative files in one operation. Batch the key paths found by search_project instead of reading files one at a time.",
    promptSnippet: "Read bounded numbered lines from several project files in one round trip.",
    parameters: Type.Object({
      paths: Type.Array(Type.String({ description: "A project-relative file path returned by search_project." }), { minItems: 1, maxItems: 10 }),
      startLine: Type.Optional(Type.Integer({ minimum: 1, description: "First line, inclusive; defaults to 1." })),
      endLine: Type.Optional(Type.Integer({ minimum: 1, description: "Last line for each file, inclusive; defaults to 160 and is capped at 250 lines." })),
    }),
    executionMode: "sequential" as const,
    async execute(_toolCallId, params, signal) {
      if (!reserveOperation()) return exhausted();
      const intercepted = await options.interceptOperation?.({ name: "read_project_files", arguments: params }, signal);
      if (intercepted !== undefined) {
        return { content: [{ type: "text" as const, text: intercepted.text }], details: { budgetExhausted: false, intercepted: true, result: intercepted.details } };
      }
      const result = await executeRepositoryOperation(options, { name: "read_project_files", arguments: params }, signal);
      return {
        content: [{ type: "text" as const, text: result.text }],
        details: { budgetExhausted: false, result: result.details },
      };
    },
  });

  const symbolTool = defineTool({
    name: "search_symbols",
    label: "Find symbol definitions",
    description: "Find likely definitions for one named symbol across common programming languages. Prefer this over a broad regex when the request names a function, class, type, or constant.",
    promptSnippet: "Find a named symbol definition with line-addressable results.",
    parameters: Type.Object({
      symbol: Type.String(),
      path: Type.Optional(Type.String()),
      glob: Type.Optional(Type.String()),
    }),
    executionMode: "sequential" as const,
    async execute(_toolCallId, params, signal) {
      if (!reserveOperation()) return exhausted();
      const operation: RepositoryOperation = { name: "search_symbols", arguments: params };
      const intercepted = await options.interceptOperation?.(operation, signal);
      if (intercepted !== undefined) return { content: [{ type: "text" as const, text: intercepted.text }], details: { budgetExhausted: false, intercepted: true, result: intercepted.details } };
      const result = await executeRepositoryOperation(options, operation, signal);
      return { content: [{ type: "text" as const, text: result.text }], details: { budgetExhausted: false, result: result.details } };
    },
  });

  const referencesTool = defineTool({
    name: "find_references",
    label: "Find symbol references",
    description: "Find line-addressable references to one exact symbol. Use after search_symbols to trace callers and consumers.",
    promptSnippet: "Find exact references to a named symbol.",
    parameters: Type.Object({
      symbol: Type.String(),
      path: Type.Optional(Type.String()),
      glob: Type.Optional(Type.String()),
    }),
    executionMode: "sequential" as const,
    async execute(_toolCallId, params, signal) {
      if (!reserveOperation()) return exhausted();
      const operation: RepositoryOperation = { name: "find_references", arguments: params };
      const intercepted = await options.interceptOperation?.(operation, signal);
      if (intercepted !== undefined) return { content: [{ type: "text" as const, text: intercepted.text }], details: { budgetExhausted: false, intercepted: true, result: intercepted.details } };
      const result = await executeRepositoryOperation(options, operation, signal);
      return { content: [{ type: "text" as const, text: result.text }], details: { budgetExhausted: false, result: result.details } };
    },
  });

  const importsTool = defineTool({
    name: "trace_imports",
    label: "Read file imports",
    description: "Return imports, exports, requires, and language module declarations from one project-relative file.",
    promptSnippet: "Trace a file's module dependencies.",
    parameters: Type.Object({ path: Type.String() }),
    executionMode: "sequential" as const,
    async execute(_toolCallId, params, signal) {
      if (!reserveOperation()) return exhausted();
      const operation: RepositoryOperation = { name: "trace_imports", arguments: params };
      const intercepted = await options.interceptOperation?.(operation, signal);
      if (intercepted !== undefined) return { content: [{ type: "text" as const, text: intercepted.text }], details: { budgetExhausted: false, intercepted: true, result: intercepted.details } };
      const result = await executeRepositoryOperation(options, operation, signal);
      return { content: [{ type: "text" as const, text: result.text }], details: { budgetExhausted: false, result: result.details } };
    },
  });

  const filesTool = defineTool({
    name: "list_source_files",
    label: "List ranked source files",
    description: "List bounded source/config files with exact byte sizes. Set sortBy to size for largest-file questions; otherwise use only when search cannot establish likely files.",
    promptSnippet: "List source files with exact byte sizes, ranked by path terms or largest size.",
    parameters: Type.Object({
      query: Type.Optional(Type.String()),
      path: Type.Optional(Type.String()),
      sortBy: Type.Optional(Type.Union([Type.Literal("path"), Type.Literal("size")])),
    }),
    executionMode: "sequential" as const,
    async execute(_toolCallId, params, signal) {
      if (!reserveOperation()) return exhausted();
      const operation: RepositoryOperation = { name: "list_source_files", arguments: params };
      const intercepted = await options.interceptOperation?.(operation, signal);
      if (intercepted !== undefined) return { content: [{ type: "text" as const, text: intercepted.text }], details: { budgetExhausted: false, intercepted: true, result: intercepted.details } };
      const result = await executeRepositoryOperation(options, operation, signal);
      return { content: [{ type: "text" as const, text: result.text }], details: { budgetExhausted: false, result: result.details } };
    },
  });

  const spanTool = defineTool({
    name: "read_project_spans",
    label: "Read exact project spans",
    description: "Read individually bounded line spans from up to ten project files. Prefer this after search_project so unrelated file prefixes do not consume the evidence budget.",
    promptSnippet: "Read exact numbered spans around relevant search matches.",
    parameters: Type.Object({
      spans: Type.Array(Type.Object({
        path: Type.String({ description: "Project-relative file path returned by search_project." }),
        startLine: Type.Integer({ minimum: 1 }),
        endLine: Type.Integer({ minimum: 1 }),
      }), { minItems: 1, maxItems: 10 }),
    }),
    executionMode: "sequential" as const,
    async execute(_toolCallId, params, signal) {
      if (!reserveOperation()) return exhausted();
      const operation: RepositoryOperation = { name: "read_project_spans", arguments: params };
      const intercepted = await options.interceptOperation?.(operation, signal);
      if (intercepted !== undefined) {
        return { content: [{ type: "text" as const, text: intercepted.text }], details: { budgetExhausted: false, intercepted: true, result: intercepted.details } };
      }
      const result = await executeRepositoryOperation(options, operation, signal);
      return { content: [{ type: "text" as const, text: result.text }], details: { budgetExhausted: false, result: result.details } };
    },
  });

  return {
    names: [...REPOSITORY_TOOL_NAMES],
    tools: [searchTool, symbolTool, referencesTool, importsTool, filesTool, readTool, spanTool],
    operations: () => operations,
    reset: () => { operations = 0; },
  };
}
