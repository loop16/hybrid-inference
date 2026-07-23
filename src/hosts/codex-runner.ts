import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createInterface } from "node:readline";
import { WebSocket, WebSocketServer } from "ws";
import { loadConfig } from "../config.js";
import { ensureOllama } from "../ollama.js";
import { PortableHybridService } from "../portable-service.js";
import { CodexHybridBridge, type CodexHybridActivity, type JsonRpcMessage } from "./codex-bridge.js";

const execFileAsync = promisify(execFile);

function parseMessage(value: string): JsonRpcMessage | undefined {
  try {
    const parsed = JSON.parse(value) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed as JsonRpcMessage : undefined;
  } catch {
    return undefined;
  }
}

function childExit(child: ChildProcess): Promise<number> {
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve(code ?? (signal === null ? 1 : 130)));
  });
}

function forwardTerminationSignals(child: ChildProcess): () => void {
  const forward = (signal: NodeJS.Signals): void => {
    if (child.exitCode === null && child.signalCode === null) child.kill(signal);
  };
  const onSigint = (): void => forward("SIGINT");
  const onSigterm = (): void => forward("SIGTERM");
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);
  return () => {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
  };
}

export function codexActivityItem(activity: CodexHybridActivity, completed: boolean): Record<string, unknown> {
  const unsuccessful = activity.route === "failed" || activity.route === "exhausted";
  return {
    type: "mcpToolCall",
    id: activity.id,
    server: "Hybrid",
    tool: `${activity.tool} · ${activity.localModel}`,
    status: completed ? (unsuccessful ? "failed" : "completed") : "inProgress",
    arguments: activity.displayArguments,
    appContext: null,
    pluginId: null,
    result: completed && !unsuccessful ? {
      content: [{
        type: "text",
        text: [
          activity.route === "takeover" ? "local takeover"
            : activity.route === "follow-up" ? "local follow-up"
              : activity.route,
          activity.localTokens === undefined ? "" : `${activity.localTokens.toLocaleString()} local tok`,
          activity.coverage === undefined ? "" : `${Math.round(activity.coverage * 100)}% coverage`,
          activity.durationMs === undefined ? "" : `${(activity.durationMs / 1_000).toFixed(1)}s`,
        ].filter(Boolean).join(" · "),
      }],
      structuredContent: null,
      _meta: null,
    } : null,
    error: unsuccessful ? {
      message: activity.route === "exhausted"
        ? "Repository-operation limit reached; answering from gathered evidence."
        : activity.error ?? "Hybrid tool failed",
    } : null,
    durationMs: activity.durationMs ?? null,
  };
}

async function terminateChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = childExit(child);
  child.kill("SIGTERM");
  await exited.catch(() => undefined);
}

async function verifyCodexProtocol(codexBin: string): Promise<string> {
  const schemaDir = await mkdtemp(path.join(os.tmpdir(), "hybrid-codex-protocol-"));
  try {
    const [{ stdout }, _generated] = await Promise.all([
      execFileAsync(codexBin, ["--version"]),
      execFileAsync(codexBin, ["app-server", "generate-ts", "--experimental", "--out", schemaDir]),
    ]);
    const [threadStart, serverRequest, threadItem, serverNotification] = await Promise.all([
      readFile(path.join(schemaDir, "v2", "ThreadStartParams.ts"), "utf8"),
      readFile(path.join(schemaDir, "ServerRequest.ts"), "utf8"),
      readFile(path.join(schemaDir, "v2", "ThreadItem.ts"), "utf8"),
      readFile(path.join(schemaDir, "ServerNotification.ts"), "utf8"),
    ]);
    if (
      !threadStart.includes("dynamicTools")
      || !serverRequest.includes('"method": "item/tool/call"')
      || !threadItem.includes('"type": "mcpToolCall"')
      || !serverNotification.includes('"method": "item/mcpToolCall/progress"')
    ) {
      throw new Error("Installed Codex app-server does not expose the tool lifecycle protocol required by Hybrid.");
    }
    return stdout.trim();
  } finally {
    await rm(schemaDir, { recursive: true, force: true });
  }
}

export async function runCodexTui(cwd: string, args: string[] = []): Promise<void> {
  const codexBin = process.env.HYBRID_CODEX_BIN || "codex";
  const codexVersion = await verifyCodexProtocol(codexBin);
  process.stderr.write(`Hybrid Codex adapter: ${codexVersion}; dynamic-tool protocol verified.\n`);
  const config = await loadConfig(cwd);
  const ollama = await ensureOllama(cwd, config.local.ollamaHost);
  const service = await PortableHybridService.create(config);
  const localModel = config.local.model.replace(/^ollama\//, "");
  process.stderr.write(`Hybrid controller ready: ${localModel}; nested live tool activity enabled.\n`);
  const sockets = new Set<WebSocket>();
  const broadcast = (message: JsonRpcMessage): void => {
    const encoded = JSON.stringify(message);
    for (const socket of sockets) if (socket.readyState === WebSocket.OPEN) socket.send(encoded);
  };
  const bridge = new CodexHybridBridge(service, {
    localModel,
    onActivityStarted: (activity) => {
      broadcast({
        method: "item/started",
        params: {
          threadId: activity.threadId,
          turnId: activity.turnId,
          startedAtMs: activity.startedAtMs,
          item: codexActivityItem(activity, false),
        },
      });
      broadcast({
        method: "item/mcpToolCall/progress",
        params: {
          threadId: activity.threadId,
          turnId: activity.turnId,
          itemId: activity.id,
          message: `searching with ${activity.localModel}`,
        },
      });
    },
    onActivityCompleted: (activity) => broadcast({
      method: "item/completed",
      params: {
        threadId: activity.threadId,
        turnId: activity.turnId,
        completedAtMs: activity.startedAtMs + (activity.durationMs ?? 0),
        item: codexActivityItem(activity, true),
      },
    }),
  });
  const appServer = spawn(codexBin, ["app-server", "--listen", "stdio://"], {
    cwd,
    env: process.env,
    stdio: ["pipe", "pipe", "inherit"],
  });
  if (appServer.stdin === null || appServer.stdout === null) throw new Error("Codex app-server did not expose stdio pipes.");

  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  const address = server.address();
  if (typeof address === "string" || address === null) throw new Error("Hybrid could not allocate a local Codex proxy port.");

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("message", (data) => {
      const message = parseMessage(data.toString());
      if (message === undefined) return;
      appServer.stdin!.write(`${JSON.stringify(bridge.decorateClientMessage(message))}\n`);
    });
  });

  const lines = createInterface({ input: appServer.stdout });
  lines.on("line", (line) => {
    const message = parseMessage(line);
    if (message === undefined) return;
    void bridge.handleServerMessage(message).then((outcome) => {
      if (outcome.handled) {
        if (outcome.response !== undefined) appServer.stdin!.write(`${JSON.stringify(outcome.response)}\n`);
        return;
      }
      broadcast(message);
    });
  });

  const tui = spawn(codexBin, [
    "--remote", `ws://127.0.0.1:${address.port}`,
    "--cd", cwd,
    "--sandbox", "read-only",
    ...args,
  ], { cwd, env: process.env, stdio: "inherit" });
  const stopForwardingSignals = forwardTerminationSignals(tui);

  try {
    const code = await childExit(tui);
    if (code !== 0 && code !== 130) throw new Error(`Codex TUI exited with status ${code}.`);
  } finally {
    stopForwardingSignals();
    lines.close();
    for (const socket of sockets) socket.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await terminateChild(appServer);
    await ollama.stop();
  }
}
