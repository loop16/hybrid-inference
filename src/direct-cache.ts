import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { HarnessConfig } from "./config.js";
import { runReadOnlyCommand } from "./command-policy.js";

/**
 * The direct baseline is the experiment's control: it depends on the frontier
 * model, its budgets, the prompt, and the repository — never on hybrid-side
 * changes. Reusing a matching control run across iterations halves the cost of
 * a suite, which buys sample size, which is what the paired confidence
 * interval actually needs.
 */

const MAX_FINGERPRINT_FILES = 4_000;

let cachedFingerprint: { cwd: string; value: Promise<string> } | undefined;

async function computeRepositoryFingerprint(cwd: string): Promise<string> {
  const hash = createHash("sha256");
  try {
    const head = await runReadOnlyCommand({ program: "git", args: ["rev-parse", "HEAD"] }, cwd, undefined, 10_000, 4_096);
    hash.update(head.stdout.trim());
    const status = await runReadOnlyCommand({ program: "git", args: ["status", "--porcelain"] }, cwd, undefined, 20_000, 262_144);
    hash.update(status.stdout);
    // Tracked-file mtimes and sizes catch edits that leave `status` output
    // unchanged, such as re-editing an already-dirty file.
    const listing = await runReadOnlyCommand({ program: "git", args: ["ls-files"] }, cwd, undefined, 20_000, 1_048_576);
    const files = listing.stdout.split("\n").filter(Boolean).slice(0, MAX_FINGERPRINT_FILES);
    for (const file of files) {
      try {
        const info = await stat(path.resolve(cwd, file));
        hash.update(`${file}:${info.mtimeMs}:${info.size}`);
      } catch {
        hash.update(`${file}:absent`);
      }
    }
  } catch {
    // A non-repository target cannot be fingerprinted; fall back to a value
    // that never matches so caching degrades to a no-op rather than lying.
    return `unfingerprintable-${Date.now()}`;
  }
  return hash.digest("hex").slice(0, 32);
}

export function repositoryFingerprint(cwd: string): Promise<string> {
  if (cachedFingerprint?.cwd !== cwd) cachedFingerprint = { cwd, value: computeRepositoryFingerprint(cwd) };
  return cachedFingerprint.value;
}

/** Forget the memoized fingerprint; the next call re-reads the repository. */
export function resetRepositoryFingerprint(): void {
  cachedFingerprint = undefined;
}

export async function directCacheKey(config: HarnessConfig, prompt: string): Promise<string> {
  const fingerprint = await repositoryFingerprint(config.cwd);
  return createHash("sha256").update(JSON.stringify({
    version: 1,
    prompt,
    fingerprint,
    frontierModel: config.frontier.model,
    frontierThinking: config.frontier.thinking,
    maxCommands: config.worker.maxCommands,
    commandOutputBytes: config.worker.commandOutputBytes,
    timeoutSeconds: config.worker.timeoutSeconds,
  })).digest("hex").slice(0, 32);
}

function cachePath(config: HarnessConfig, key: string): string {
  return path.join(config.stateDir, "benchmarks", "direct-cache", `${key}.json`);
}

export async function readDirectCache<T>(config: HarnessConfig, key: string): Promise<T | undefined> {
  try {
    const stored = JSON.parse(await readFile(cachePath(config, key), "utf8")) as { version?: unknown; result?: unknown };
    if (stored.version !== 1 || stored.result === undefined) return undefined;
    return stored.result as T;
  } catch {
    return undefined;
  }
}

export async function writeDirectCache(config: HarnessConfig, key: string, result: unknown): Promise<void> {
  const target = cachePath(config, key);
  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  await writeFile(target, `${JSON.stringify({ version: 1, createdAt: new Date().toISOString(), result }, null, 2)}\n`, { mode: 0o600 });
}
