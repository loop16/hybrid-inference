import { tool, type Plugin, type ToolDefinition } from "@opencode-ai/plugin";
import { loadConfig } from "../config.js";
import { ensureOllama } from "../ollama.js";
import { PortableHybridService } from "../portable-service.js";
import { parseRepositoryOperation, type RepositoryToolName } from "../repository-contract.js";
import { PORTABLE_SUPERVISOR_INSTRUCTIONS } from "../host-instructions.js";

async function executePortableTool(
  service: PortableHybridService,
  name: RepositoryToolName,
  rawArguments: unknown,
  sessionID: string,
  signal: AbortSignal,
) {
  const operation = parseRepositoryOperation(name, rawArguments);
  const result = await service.handleOperation(sessionID, operation, signal);
  return {
    title: `Hybrid: ${name} (${result.route})`,
    output: result.text,
    metadata: { route: result.route, details: result.details },
  };
}

function hybridTools(service: PortableHybridService): Record<string, ToolDefinition> {
  const optionalString = tool.schema.string().optional();
  return {
    search_project: tool({
      description: "Search project text with one bounded regex and return project-relative path:line matches.",
      args: { query: tool.schema.string(), path: optionalString, glob: optionalString },
      execute: (args, context) => executePortableTool(service, "search_project", args, context.sessionID, context.abort),
    }),
    search_symbols: tool({
      description: "Find likely definitions for one named symbol with line-addressable results.",
      args: { symbol: tool.schema.string(), path: optionalString, glob: optionalString },
      execute: (args, context) => executePortableTool(service, "search_symbols", args, context.sessionID, context.abort),
    }),
    find_references: tool({
      description: "Find exact line-addressable references to one symbol.",
      args: { symbol: tool.schema.string(), path: optionalString, glob: optionalString },
      execute: (args, context) => executePortableTool(service, "find_references", args, context.sessionID, context.abort),
    }),
    trace_imports: tool({
      description: "Return imports, exports, requires, and module declarations from one project-relative file.",
      args: { path: tool.schema.string() },
      execute: (args, context) => executePortableTool(service, "trace_imports", args, context.sessionID, context.abort),
    }),
    list_source_files: tool({
      description: "List bounded source/config files with exact byte sizes; sort by size for largest-file questions.",
      args: { query: optionalString, path: optionalString, sortBy: optionalString },
      execute: (args, context) => executePortableTool(service, "list_source_files", args, context.sessionID, context.abort),
    }),
    read_project_files: tool({
      description: "Read one bounded numbered line range from up to ten project-relative files.",
      args: {
        paths: tool.schema.array(tool.schema.string()).min(1).max(10),
        startLine: tool.schema.number().int().min(1).optional(),
        endLine: tool.schema.number().int().min(1).optional(),
      },
      execute: (args, context) => executePortableTool(service, "read_project_files", args, context.sessionID, context.abort),
    }),
    read_project_spans: tool({
      description: "Read individually bounded numbered line spans from up to ten project files.",
      args: {
        spans: tool.schema.array(tool.schema.object({
          path: tool.schema.string(),
          startLine: tool.schema.number().int().min(1),
          endLine: tool.schema.number().int().min(1),
        })).min(1).max(10),
      },
      execute: (args, context) => executePortableTool(service, "read_project_spans", args, context.sessionID, context.abort),
    }),
  };
}

export const HybridOpenCodePlugin: Plugin = async ({ directory }) => {
  const config = await loadConfig(directory);
  const ollama = await ensureOllama(directory, config.local.ollamaHost);
  const service = await PortableHybridService.create(config);

  return {
    tool: hybridTools(service),
    async config(activeConfig) {
      activeConfig.tools = {
        ...activeConfig.tools,
        bash: false,
        read: false,
        glob: false,
        grep: false,
        list: false,
        edit: false,
        write: false,
        apply_patch: false,
      };
    },
    async "chat.message"(input, output) {
      const request = output.parts.flatMap((part) => {
        if (part.type !== "text") return [];
        return [part.text];
      }).join("\n").trim();
      service.beginTurn(input.sessionID, request);
    },
    async event({ event }) {
      if (event.type === "message.part.updated") {
        const { part, delta } = event.properties;
        if (part.type === "reasoning" && typeof delta === "string") service.observeReasoning(part.sessionID, delta);
      } else if (event.type === "session.idle") {
        service.finishTurn(event.properties.sessionID);
      }
    },
    async "experimental.chat.system.transform"(_input, output) {
      output.system.push(PORTABLE_SUPERVISOR_INSTRUCTIONS);
    },
    async dispose() {
      await ollama.stop();
    },
  };
};
