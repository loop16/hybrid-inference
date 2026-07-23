import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { loadConfig } from "../config.js";

const execFileAsync = promisify(execFile);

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

export async function runOpenCodeTui(cwd: string, args: string[] = []): Promise<void> {
  const opencodeBin = process.env.HYBRID_OPENCODE_BIN || "opencode";
  const { stdout } = await execFileAsync(opencodeBin, ["--version"]);
  const version = stdout.trim();
  process.stderr.write(`Hybrid OpenCode adapter: ${version}; plugin API built against 1.18.4.\n`);
  await loadConfig(cwd);
  const configDir = await mkdtemp(path.join(os.tmpdir(), "hybrid-opencode-"));
  const pluginsDir = path.join(configDir, "plugins");
  await mkdir(pluginsDir, { recursive: true, mode: 0o700 });
  const pluginUrl = new URL("./opencode-plugin.js", import.meta.url).href;
  await writeFile(
    path.join(pluginsDir, "hybrid.js"),
    `export { HybridOpenCodePlugin } from ${JSON.stringify(pluginUrl)};\n`,
    { mode: 0o600 },
  );

  const child = spawn(opencodeBin, args, {
    cwd,
    env: { ...process.env, OPENCODE_CONFIG_DIR: configDir },
    stdio: "inherit",
  });
  const stopForwardingSignals = forwardTerminationSignals(child);
  try {
    const code = await new Promise<number>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (value, signal) => resolve(value ?? (signal === null ? 1 : 130)));
    });
    if (code !== 0 && code !== 130) throw new Error(`OpenCode TUI exited with status ${code}.`);
  } finally {
    stopForwardingSignals();
    await rm(configDir, { recursive: true, force: true });
  }
}
