import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";

const ALLOWED_PROGRAMS = new Set(["git", "head", "pwd", "rg", "sed", "tail", "wc"]);
const ALLOWED_GIT_SUBCOMMANDS = new Set(["diff", "grep", "log", "ls-files", "rev-parse", "show", "status"]);
const FORBIDDEN_RG_FLAGS = ["--pre", "--pre-glob"];

const PROGRAM_CANDIDATES: Record<string, string[]> = {
  git: ["/usr/bin/git"],
  head: ["/usr/bin/head"],
  pwd: ["/bin/pwd"],
  rg: [
    "/Applications/ChatGPT.app/Contents/Resources/rg",
    "/opt/homebrew/bin/rg",
    "/usr/local/bin/rg",
  ],
  sed: ["/usr/bin/sed"],
  tail: ["/usr/bin/tail"],
  wc: ["/usr/bin/wc"],
};

export interface CommandRequest {
  program: string;
  args: string[];
}

export interface CommandResult {
  command: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
}

function containsEscapingPath(value: string): boolean {
  if (value.startsWith("/") || value.startsWith("~")) return true;
  return value.split(/[\\/]/).includes("..");
}

export function validateReadOnlyCommand(request: CommandRequest): string | undefined {
  if (!ALLOWED_PROGRAMS.has(request.program)) {
    return `Program ${JSON.stringify(request.program)} is not in the read-only allowlist.`;
  }
  if (request.args.some((arg) => arg.includes("\0") || arg.includes("\n") || containsEscapingPath(arg))) {
    return "Arguments may not contain newlines, NUL bytes, absolute paths, home paths, or parent-directory traversal.";
  }
  if (request.program === "git") {
    const subcommand = request.args[0];
    if (subcommand === undefined || !ALLOWED_GIT_SUBCOMMANDS.has(subcommand)) {
      return `Git subcommand must be one of: ${[...ALLOWED_GIT_SUBCOMMANDS].join(", ")}.`;
    }
  }
  if (request.program === "sed" && request.args.some((arg) => arg === "-i" || arg.startsWith("-i"))) {
    return "In-place sed edits are not allowed.";
  }
  if (request.program === "rg" && request.args.some((arg) => FORBIDDEN_RG_FLAGS.some((flag) => arg === flag || arg.startsWith(`${flag}=`)))) {
    return "rg preprocessor flags are not allowed because they can execute programs.";
  }
  return undefined;
}

function printableCommand(request: CommandRequest): string {
  return [request.program, ...request.args]
    .map((part) => (/^[A-Za-z0-9_./:=,@%+-]+$/.test(part) ? part : JSON.stringify(part)))
    .join(" ");
}

function resolveProgram(program: string): string {
  for (const candidate of PROGRAM_CANDIDATES[program] ?? []) {
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Try the next known installation path, then fall back to PATH.
    }
  }
  return program;
}

export async function runReadOnlyCommand(
  request: CommandRequest,
  cwd: string,
  signal?: AbortSignal,
  timeoutMs = 20_000,
  maxBytes = 64 * 1024,
): Promise<CommandResult> {
  const policyError = validateReadOnlyCommand(request);
  if (policyError !== undefined) throw new Error(policyError);

  const args = request.program === "git" && ["diff", "show", "log"].includes(request.args[0] ?? "")
    ? [request.args[0]!, "--no-ext-diff", "--no-textconv", ...request.args.slice(1)]
    : request.args;

  return await new Promise<CommandResult>((resolve, reject) => {
    const child = spawn(resolveProgram(request.program), args, {
      cwd,
      shell: false,
      env: {
        ...process.env,
        GIT_EXTERNAL_DIFF: "/usr/bin/false",
        GIT_PAGER: "cat",
        PAGER: "cat",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = Buffer.alloc(0);
    let stderr = Buffer.alloc(0);
    let truncated = false;
    let timedOut = false;

    const append = (current: Buffer, chunk: Buffer): Buffer => {
      if (current.length >= maxBytes) {
        truncated = true;
        return current;
      }
      const remaining = maxBytes - current.length;
      if (chunk.length > remaining) truncated = true;
      return Buffer.concat([current, chunk.subarray(0, remaining)]);
    };

    child.stdout.on("data", (chunk: Buffer) => { stdout = append(stdout, chunk); });
    child.stderr.on("data", (chunk: Buffer) => { stderr = append(stderr, chunk); });
    child.on("error", reject);

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, timeoutMs);

    const abort = () => child.kill("SIGTERM");
    signal?.addEventListener("abort", abort, { once: true });

    child.on("close", (exitCode) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      resolve({
        command: printableCommand({ program: request.program, args }),
        exitCode,
        stdout: stdout.toString("utf8"),
        stderr: stderr.toString("utf8"),
        truncated,
        timedOut,
      });
    });
  });
}
