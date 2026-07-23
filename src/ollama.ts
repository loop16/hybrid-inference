import { spawn, type ChildProcess } from "node:child_process";
import { access, mkdir, open } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";

export interface OllamaModelInfo {
  name: string;
  size: number;
  modifiedAt: string;
  capabilities: string[];
  nativeContextWindow: number;
}

export interface OllamaRuntime {
  binary: string;
  version: string;
  host: string;
  startedByHarness: boolean;
  listModels(): Promise<OllamaModelInfo[]>;
  stop(): Promise<void>;
}

const STANDARD_OLLAMA_PATHS = [
  "/opt/homebrew/bin/ollama",
  "/usr/local/bin/ollama",
  "/Applications/Ollama.app/Contents/Resources/ollama",
  "/Applications/Ollama.app/Contents/MacOS/Ollama",
];

async function executable(candidate: string): Promise<boolean> {
  try {
    await access(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function findOllamaBinary(): Promise<string | undefined> {
  const pathCandidates = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean).map((entry) => path.join(entry, "ollama"));
  const candidates = [process.env.OLLAMA_BIN, ...pathCandidates, ...STANDARD_OLLAMA_PATHS].filter((value): value is string => Boolean(value));
  for (const candidate of [...new Set(candidates)]) {
    if (await executable(candidate)) return candidate;
  }
  return undefined;
}

export async function getOllamaVersion(binary: string): Promise<string> {
  return await new Promise<string>((resolve) => {
    const child = spawn(binary, ["--version"], { shell: false, stdio: ["ignore", "pipe", "pipe"] });
    let text = "";
    child.stdout?.on("data", (chunk: Buffer) => { text += chunk.toString("utf8"); });
    child.stderr?.on("data", (chunk: Buffer) => { text += chunk.toString("utf8"); });
    child.once("error", () => resolve("unknown"));
    child.once("exit", () => resolve(text.match(/\b\d+\.\d+\.\d+\b/)?.[0] ?? "unknown"));
  });
}

async function fetchJson<T>(url: string, init?: RequestInit, timeoutMs = 3_000): Promise<T> {
  const signal = AbortSignal.timeout(timeoutMs);
  const response = await fetch(url, { ...init, signal });
  if (!response.ok) throw new Error(`Ollama returned HTTP ${response.status} for ${new URL(url).pathname}.`);
  return await response.json() as T;
}

export async function isOllamaRunning(host: string): Promise<boolean> {
  try {
    await fetchJson(`${host.replace(/\/$/, "")}/api/version`);
    return true;
  } catch {
    return false;
  }
}

async function waitUntilRunning(host: string, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Ollama exited during startup with code ${child.exitCode}.`);
    if (await isOllamaRunning(host)) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("Ollama did not become ready within 20 seconds.");
}

async function getModelInfo(host: string, name: string, size: number, modifiedAt: string): Promise<OllamaModelInfo> {
  const result = await fetchJson<{ capabilities?: unknown; model_info?: Record<string, unknown> }>(
    `${host.replace(/\/$/, "")}/api/show`,
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: name }) },
    15_000,
  );
  const contexts = Object.entries(result.model_info ?? {})
    .filter(([key, value]) => key.endsWith("context_length") && typeof value === "number" && Number.isSafeInteger(value) && value > 0)
    .map(([, value]) => value as number);
  const capabilities = Array.isArray(result.capabilities)
    ? result.capabilities.filter((value): value is string => typeof value === "string")
    : [];
  return {
    name,
    size,
    modifiedAt,
    capabilities,
    nativeContextWindow: contexts.length > 0 ? Math.max(...contexts) : 0,
  };
}

/**
 * Ask Ollama to load the model into memory (an empty generate request) and keep
 * it resident, so the first real sidecar or worker call skips the cold start.
 */
export async function warmOllamaModel(host: string, model: string, keepAlive = "15m"): Promise<void> {
  await fetchJson(
    `${host.replace(/\/$/, "")}/api/generate`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, prompt: "", stream: false, keep_alive: keepAlive }),
    },
    30_000,
  );
}

export async function listOllamaModels(host: string): Promise<OllamaModelInfo[]> {
  const result = await fetchJson<{ models?: Array<{ name?: string; size?: number; modified_at?: string }> }>(
    `${host.replace(/\/$/, "")}/api/tags`,
    undefined,
    10_000,
  );
  const models = (result.models ?? []).filter((item): item is { name: string; size?: number; modified_at?: string } => typeof item.name === "string");
  return await Promise.all(models.map((item) => getModelInfo(host, item.name, item.size ?? 0, item.modified_at ?? "")));
}

export async function ensureOllama(cwd: string, host = "http://127.0.0.1:11434"): Promise<OllamaRuntime> {
  const binary = await findOllamaBinary();
  if (binary === undefined) {
    throw new Error("Ollama was not found in PATH or the standard macOS install locations. Set OLLAMA_BIN to its executable path.");
  }
  const version = await getOllamaVersion(binary);

  let child: ChildProcess | undefined;
  if (!await isOllamaRunning(host)) {
    const stateDir = path.join(cwd, ".hybrid");
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    const log = await open(path.join(stateDir, "ollama.log"), "a", 0o600);
    child = spawn(binary, ["serve"], {
      env: {
        ...process.env,
        OLLAMA_HOST: host,
        // Two inference slots so the takeover's parallel workers actually run
        // concurrently instead of queueing on one slot. Overridable via env.
        OLLAMA_NUM_PARALLEL: process.env.OLLAMA_NUM_PARALLEL ?? "2",
        // Quantized KV cache halves per-slot context memory with negligible
        // quality loss; requires flash attention, which Ollama enables on
        // Apple Silicon. Overridable via env.
        OLLAMA_KV_CACHE_TYPE: process.env.OLLAMA_KV_CACHE_TYPE ?? "q8_0",
      },
      shell: false,
      stdio: ["ignore", log.fd, log.fd],
    });
    await log.close();
    try {
      await waitUntilRunning(host, child);
    } catch (error) {
      child.kill("SIGTERM");
      throw error;
    }
  }

  return {
    binary,
    version,
    host,
    startedByHarness: child !== undefined,
    listModels: () => listOllamaModels(host),
    async stop() {
      if (child === undefined || child.exitCode !== null) return;
      child.kill("SIGTERM");
      await Promise.race([
        new Promise<void>((resolve) => child?.once("exit", () => resolve())),
        new Promise<void>((resolve) => setTimeout(resolve, 3_000)),
      ]);
    },
  };
}

export async function pullOllamaModel(cwd: string, model: string, host = "http://127.0.0.1:11434"): Promise<OllamaModelInfo> {
  if (!/^[A-Za-z0-9._:/-]+$/.test(model)) throw new Error("Invalid Ollama model name.");
  const runtime = await ensureOllama(cwd, host);
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(runtime.binary, ["pull", model], {
        env: { ...process.env, OLLAMA_HOST: host },
        shell: false,
        stdio: "inherit",
      });
      child.once("error", reject);
      child.once("exit", (code) => {
        if (code === 0) resolve();
        else reject(new Error([
          `ollama pull exited with code ${String(code)}. Installed Ollama version: ${runtime.version}.`,
          binaryUpgradeHint(runtime.binary),
        ].filter(Boolean).join(" ")));
      });
    });
    const installed = await runtime.listModels();
    const selected = installed.find((item) => item.name === model || item.name === `${model}:latest`);
    if (selected === undefined) throw new Error(`Ollama pulled ${model}, but it was not returned by the installed-model API.`);
    return selected;
  } finally {
    await runtime.stop();
  }
}

function binaryUpgradeHint(binary: string): string {
  if (binary.startsWith("/opt/homebrew/")) return "Upgrade it with: /opt/homebrew/bin/brew upgrade ollama";
  if (binary.startsWith("/usr/local/")) return "Upgrade Ollama with your package manager or the installer at https://ollama.com/download";
  return "Upgrade Ollama at https://ollama.com/download";
}
