export const REPOSITORY_TOOL_NAMES = [
  "search_project",
  "search_symbols",
  "find_references",
  "trace_imports",
  "list_source_files",
  "read_project_files",
  "read_project_spans",
] as const;

export type RepositoryToolName = (typeof REPOSITORY_TOOL_NAMES)[number];

export type RepositoryOperation =
  | { name: "search_project"; arguments: { query: string; path?: string; glob?: string } }
  | { name: "search_symbols"; arguments: { symbol: string; path?: string; glob?: string } }
  | { name: "find_references"; arguments: { symbol: string; path?: string; glob?: string } }
  | { name: "trace_imports"; arguments: { path: string } }
  | { name: "list_source_files"; arguments: { query?: string; path?: string; sortBy?: "path" | "size" } }
  | { name: "read_project_files"; arguments: { paths: string[]; startLine?: number; endLine?: number } }
  | { name: "read_project_spans"; arguments: { spans: Array<{ path: string; startLine: number; endLine: number }> } };

export interface RepositoryToolSpec {
  name: RepositoryToolName;
  label: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties: false;
  };
}

const optionalPath = { type: "string", description: "Optional project-relative file or directory." };

export const REPOSITORY_TOOL_SPECS: readonly RepositoryToolSpec[] = [
  {
    name: "search_project",
    label: "Search project text",
    description: "Search project text with one bounded ripgrep regex. Returns project-relative path:line:content matches.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "A ripgrep regex. Use | to combine related terms." },
        path: optionalPath,
        glob: { type: "string", description: "Optional source-file glob." },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "search_symbols",
    label: "Find symbol definitions",
    description: "Find likely definitions for one named symbol across common programming languages.",
    inputSchema: {
      type: "object",
      properties: { symbol: { type: "string" }, path: optionalPath, glob: { type: "string" } },
      required: ["symbol"],
      additionalProperties: false,
    },
  },
  {
    name: "find_references",
    label: "Find symbol references",
    description: "Find line-addressable references to one exact symbol.",
    inputSchema: {
      type: "object",
      properties: { symbol: { type: "string" }, path: optionalPath, glob: { type: "string" } },
      required: ["symbol"],
      additionalProperties: false,
    },
  },
  {
    name: "trace_imports",
    label: "Read file imports",
    description: "Return imports, exports, requires, and module declarations from one project-relative file.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "list_source_files",
    label: "List ranked source files",
    description: "List bounded source/config files with exact byte sizes. Set sortBy to size for largest-file questions.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        path: optionalPath,
        sortBy: { type: "string", enum: ["path", "size"], description: "Sort by ranked path (default) or largest byte size first." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "read_project_files",
    label: "Read project files",
    description: "Read the same bounded numbered line range from up to ten project-relative files.",
    inputSchema: {
      type: "object",
      properties: {
        paths: { type: "array", minItems: 1, maxItems: 10, items: { type: "string" } },
        startLine: { type: "integer", minimum: 1 },
        endLine: { type: "integer", minimum: 1 },
      },
      required: ["paths"],
      additionalProperties: false,
    },
  },
  {
    name: "read_project_spans",
    label: "Read exact project spans",
    description: "Read individually bounded numbered line spans from up to ten project files.",
    inputSchema: {
      type: "object",
      properties: {
        spans: {
          type: "array",
          minItems: 1,
          maxItems: 10,
          items: {
            type: "object",
            properties: {
              path: { type: "string" },
              startLine: { type: "integer", minimum: 1 },
              endLine: { type: "integer", minimum: 1 },
            },
            required: ["path", "startLine", "endLine"],
            additionalProperties: false,
          },
        },
      },
      required: ["spans"],
      additionalProperties: false,
    },
  },
] as const;

function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${label} must be an object.`);
  return value as Record<string, unknown>;
}

function stringValue(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${label} must be a non-empty string.`);
  return value;
}

function optionalString(value: unknown, label: string): string | undefined {
  return value === undefined ? undefined : stringValue(value, label);
}

function positiveInteger(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw new Error(`${label} must be a positive integer.`);
  return value as number;
}

function withOptionalStrings<T extends Record<string, unknown>>(base: T, value: Record<string, unknown>, names: readonly string[]): T & Record<string, string> {
  const result: Record<string, unknown> = { ...base };
  for (const name of names) {
    const parsed = optionalString(value[name], name);
    if (parsed !== undefined) result[name] = parsed;
  }
  return result as T & Record<string, string>;
}

export function parseRepositoryOperation(name: string, rawArguments: unknown): RepositoryOperation {
  const args = record(rawArguments, `${name} arguments`);
  if (name === "search_project") {
    return { name, arguments: withOptionalStrings({ query: stringValue(args.query, "query") }, args, ["path", "glob"]) };
  }
  if (name === "search_symbols" || name === "find_references") {
    return { name, arguments: withOptionalStrings({ symbol: stringValue(args.symbol, "symbol") }, args, ["path", "glob"]) };
  }
  if (name === "trace_imports") return { name, arguments: { path: stringValue(args.path, "path") } };
  if (name === "list_source_files") {
    const parsed: Extract<RepositoryOperation, { name: "list_source_files" }>["arguments"] = withOptionalStrings({}, args, ["query", "path"]);
    if (args.sortBy !== undefined) {
      if (args.sortBy !== "path" && args.sortBy !== "size") throw new Error("sortBy must be path or size.");
      parsed.sortBy = args.sortBy;
    }
    return { name, arguments: parsed };
  }
  if (name === "read_project_files") {
    if (!Array.isArray(args.paths) || args.paths.length < 1 || args.paths.length > 10) throw new Error("paths must contain from one to ten paths.");
    const parsed: Extract<RepositoryOperation, { name: "read_project_files" }>["arguments"] = {
      paths: args.paths.map((value, index) => stringValue(value, `paths[${index}]`)),
    };
    if (args.startLine !== undefined) parsed.startLine = positiveInteger(args.startLine, "startLine");
    if (args.endLine !== undefined) parsed.endLine = positiveInteger(args.endLine, "endLine");
    return { name, arguments: parsed };
  }
  if (name === "read_project_spans") {
    if (!Array.isArray(args.spans) || args.spans.length < 1 || args.spans.length > 10) throw new Error("spans must contain from one to ten spans.");
    return {
      name,
      arguments: {
        spans: args.spans.map((value, index) => {
          const span = record(value, `spans[${index}]`);
          return {
            path: stringValue(span.path, `spans[${index}].path`),
            startLine: positiveInteger(span.startLine, `spans[${index}].startLine`),
            endLine: positiveInteger(span.endLine, `spans[${index}].endLine`),
          };
        }),
      },
    };
  }
  throw new Error(`Unknown Hybrid repository operation: ${name}.`);
}
