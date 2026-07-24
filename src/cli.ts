#!/usr/bin/env node
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { loadConfig, parseModelRef, readSavedConfig, writeSavedConfig } from "./config.js";
import { createHybridHarness } from "./harness.js";
import { usageSummary } from "./messages.js";
import { ensureOllama, pullOllamaModel } from "./ollama.js";
import { runSetup, runStatus } from "./setup.js";
import { formatBenchmarkSummary, runBenchmark, type BenchmarkAblation } from "./benchmark.js";
import { formatSuiteSummary, runBenchmarkSuite } from "./suite.js";
import { runCodexTui } from "./hosts/codex-runner.js";
import { runOpenCodeTui } from "./hosts/opencode-runner.js";

function printUsage(): void {
  output.write([
    "Hybrid Inference",
    "",
    "  hybrid setup [--portable] choose local policy; omit --portable for Pi frontier setup",
    "  hybrid status             show runtime, authentication, and context policy",
    "  hybrid chat               start an interactive session",
    "  hybrid chat <prompt>      run one request",
    "  hybrid codex [args...]    open Codex TUI with the Hybrid controller",
    "  hybrid opencode [args...] open OpenCode TUI with the Hybrid plugin",
    "  hybrid benchmark [--runs N] [--ablation NAME] <prompt>",
    "  hybrid suite [--runs N] [--file PATH] [--case ID] [--judge] [--parallel] [--cache-direct] [--ablation NAME]",
    "  hybrid pull <ollama-model> [--select]",
    "  hybrid <prompt>           shorthand for a one-shot request",
    "",
  ].join("\n"));
}

const ABLATIONS = ["no-followup", "single-worker", "cold-start"] as const;

function parseAblation(value: string): BenchmarkAblation[] {
  const parsed = value.split(",").filter(Boolean);
  for (const entry of parsed) {
    if (!ABLATIONS.includes(entry as BenchmarkAblation)) throw new Error(`Unknown ablation ${entry}. Choose: ${ABLATIONS.join(", ")}.`);
  }
  return parsed as BenchmarkAblation[];
}

function parseSuiteArgs(args: string[], cwd: string): { suitePath: string; runs: number; caseIds: string[]; judge: boolean; parallel: boolean; cacheDirect: boolean; ablations: BenchmarkAblation[] } {
  let runs = 1;
  let judge = false;
  let parallel = false;
  let cacheDirect = false;
  let suitePath = path.join(cwd, ".hybrid", "benchmark-suite.json");
  const caseIds: string[] = [];
  const ablations: BenchmarkAblation[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index];
    const next = args[index + 1];
    if (value === "--runs") {
      if (next === undefined) throw new Error("--runs requires an integer from 1 to 10.");
      runs = Number.parseInt(next, 10);
      if (String(runs) !== next || runs < 1 || runs > 10) throw new Error("--runs requires an integer from 1 to 10.");
      index += 1;
    } else if (value === "--file") {
      if (next === undefined) throw new Error("--file requires a path.");
      suitePath = path.resolve(cwd, next);
      index += 1;
    } else if (value === "--case") {
      if (next === undefined) throw new Error("--case requires a case id.");
      caseIds.push(next);
      index += 1;
    } else if (value === "--judge") {
      judge = true;
    } else if (value === "--parallel") {
      parallel = true;
    } else if (value === "--cache-direct") {
      cacheDirect = true;
    } else if (value === "--ablation") {
      if (next === undefined) throw new Error("--ablation requires a value.");
      ablations.push(...parseAblation(next));
      index += 1;
    } else {
      throw new Error(`Unknown suite argument: ${value}.`);
    }
  }
  return { suitePath, runs, caseIds, judge, parallel, cacheDirect, ablations: [...new Set(ablations)] };
}

function parseBenchmarkArgs(args: string[]): { prompt: string; runs: number; ablations: BenchmarkAblation[] } {
  let runs = 1;
  const promptParts: string[] = [];
  const ablations: BenchmarkAblation[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index];
    if (value === "--runs") {
      const raw = args[index + 1];
      if (raw === undefined) throw new Error("--runs requires an integer from 1 to 10.");
      runs = Number.parseInt(raw, 10);
      if (String(runs) !== raw || runs < 1 || runs > 10) throw new Error("--runs requires an integer from 1 to 10.");
      index += 1;
    } else if (value === "--ablation") {
      const raw = args[index + 1];
      if (raw === undefined) throw new Error("--ablation requires a value.");
      ablations.push(...parseAblation(raw));
      index += 1;
    } else if (value !== "--prompt" && value !== undefined) {
      promptParts.push(value);
    }
  }
  const prompt = promptParts.join(" ").trim();
  if (prompt.length === 0) throw new Error("Provide a benchmark prompt, for example: hybrid benchmark --runs 3 \"Find the auth flow\".");
  return { prompt, runs, ablations: [...new Set(ablations)] };
}

async function runBenchmarkCli(args: string[], cwd = process.cwd()): Promise<void> {
  if (await readSavedConfig(cwd) === undefined) {
    if (!input.isTTY) throw new Error("This project is not configured. Run `hybrid setup` in an interactive terminal.");
    output.write("No project configuration exists yet; starting setup.\n\n");
    await runSetup(cwd);
  }
  const { prompt, runs, ablations } = parseBenchmarkArgs(args);
  const config = await loadConfig(cwd);
  const ollama = await ensureOllama(cwd, config.local.ollamaHost);
  const stopForSignal = () => { void ollama.stop().finally(() => process.exit(130)); };
  process.once("SIGINT", stopForSignal);
  process.once("SIGTERM", stopForSignal);
  try {
    const result = await runBenchmark(config, prompt, runs, { ablations });
    output.write(`${formatBenchmarkSummary(result.report)}\n`);
    output.write(`Full report: ${result.reportPath}\n`);
    output.write("Review the two saved answers for correctness before treating token reduction as a win.\n");
  } finally {
    process.removeListener("SIGINT", stopForSignal);
    process.removeListener("SIGTERM", stopForSignal);
    await ollama.stop();
  }
}

async function runSuiteCli(args: string[], cwd = process.cwd()): Promise<void> {
  if (await readSavedConfig(cwd) === undefined) {
    if (!input.isTTY) throw new Error("This project is not configured. Run `hybrid setup` in an interactive terminal.");
    output.write("No project configuration exists yet; starting setup.\n\n");
    await runSetup(cwd);
  }
  const parsed = parseSuiteArgs(args, cwd);
  const config = await loadConfig(cwd);
  const ollama = await ensureOllama(cwd, config.local.ollamaHost);
  const stopForSignal = () => { void ollama.stop().finally(() => process.exit(130)); };
  process.once("SIGINT", stopForSignal);
  process.once("SIGTERM", stopForSignal);
  try {
    const result = await runBenchmarkSuite(config, parsed.suitePath, parsed.runs, parsed.caseIds, {
      judge: parsed.judge,
      parallel: parsed.parallel,
      ablations: parsed.ablations,
    });
    output.write(`${formatSuiteSummary(result.report)}\n`);
    output.write(`Full suite report: ${result.reportPath}\n`);
  } finally {
    process.removeListener("SIGINT", stopForSignal);
    process.removeListener("SIGTERM", stopForSignal);
    await ollama.stop();
  }
}

async function runChat(promptParts: string[], cwd = process.cwd()): Promise<void> {
  if (await readSavedConfig(cwd) === undefined) {
    if (!input.isTTY) throw new Error("This project is not configured. Run `hybrid setup` in an interactive terminal.");
    output.write("No project configuration exists yet; starting setup.\n\n");
    await runSetup(cwd);
  }

  const config = await loadConfig(cwd);
  const ollama = await ensureOllama(cwd, config.local.ollamaHost);
  let harness: Awaited<ReturnType<typeof createHybridHarness>> | undefined;
  const stopForSignal = () => {
    harness?.session.dispose();
    void ollama.stop().finally(() => process.exit(130));
  };
  process.once("SIGINT", stopForSignal);
  process.once("SIGTERM", stopForSignal);

  try {
    const selectedLocal = parseModelRef(config.local.model).id;
    const installed = await ollama.listModels();
    if (!installed.some((model) => model.name === selectedLocal)) {
      throw new Error(`Configured local model ${selectedLocal} is not installed. Run \`hybrid setup\` to select an installed model.`);
    }
    harness = await createHybridHarness(config);
    process.stderr.write(`Frontier: ${harness.frontierModel}\nLocal worker: ${harness.localModel}\n`);
    process.stderr.write(
      `Sidecar: ${config.sidecar.interruptionMode}, ${config.sidecar.decisionTimeoutMilliseconds}ms decision timeout\n` +
      `Local context: fresh per delegation, ${config.local.contextWindow.toLocaleString()} tokens, ` +
      `${config.worker.maxCommands} repository operations, ${config.worker.commandOutputBytes.toLocaleString()} bytes/operation\n`,
    );
    if (ollama.startedByHarness) process.stderr.write("Ollama: started automatically for this session\n");

    harness.session.subscribe((event) => {
      if (event.type !== "message_update") return;
      const update = event.assistantMessageEvent;
      if (update.type === "text_delta") output.write(update.delta);
    });

    const oneShot = promptParts.join(" ").trim();
    if (oneShot.length > 0) {
      await harness.prompt(oneShot);
      output.write("\n");
      const usage = usageSummary(harness.session.messages);
      process.stderr.write(`Frontier tokens: ${usage.total} (input ${usage.input}, output ${usage.output}, cache read ${usage.cacheRead})\n`);
      return;
    }

    const readline = createInterface({ input, output });
    output.write("Hybrid harness ready. Type /exit to quit, /usage for frontier usage, or /context for the local context policy.\n");
    try {
      while (true) {
        const value = (await readline.question("\nyou> ")).trim();
        if (value === "/exit" || value === "/quit") break;
        if (value === "/usage") {
          const usage = usageSummary(harness.session.messages);
          output.write(`Frontier tokens: ${usage.total} (input ${usage.input}, output ${usage.output}, cache read ${usage.cacheRead})\n`);
          continue;
        }
        if (value === "/context") {
          output.write([
            "Local context mode: fresh per delegation (no local chat persistence)",
            `Sidecar: ${config.sidecar.interruptionMode}; decision timeout ${config.sidecar.decisionTimeoutMilliseconds}ms; starts after ${config.sidecar.minimumReasoningCharacters} exposed reasoning character(s)`,
            `Context window: ${config.local.contextWindow.toLocaleString()} tokens`,
            `Final output cap: ${config.local.maxOutputTokens.toLocaleString()} tokens`,
            `Compaction: reserve ${config.worker.compactionReserveTokens.toLocaleString()}, keep ${config.worker.compactionKeepRecentTokens.toLocaleString()} recent evidence tokens`,
            `Tools: adaptive direct/local route; ${config.worker.maxDelegationsPerTurn} delegation(s), ${config.worker.maxCommands} repository operations each, ${config.worker.commandOutputBytes.toLocaleString()} bytes/operation, ${config.worker.timeoutSeconds}s wall clock`,
            `Frontier return: ${config.worker.maxResultChars.toLocaleString()} characters plus an artifact id`,
            "",
          ].join("\n"));
          continue;
        }
        if (value.length === 0) continue;
        output.write("assistant> ");
        await harness.prompt(value);
        output.write("\n");
      }
    } finally {
      readline.close();
    }
  } finally {
    process.removeListener("SIGINT", stopForSignal);
    process.removeListener("SIGTERM", stopForSignal);
    harness?.session.dispose();
    await ollama.stop();
  }
}

async function ensurePortableSetup(cwd = process.cwd()): Promise<void> {
  if (await readSavedConfig(cwd) !== undefined) return;
  if (!input.isTTY) throw new Error("This project is not configured. Run `hybrid setup --portable` in an interactive terminal.");
  output.write("No project configuration exists yet; starting portable setup.\n\n");
  await runSetup(cwd, { portable: true });
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "--help" || command === "-h" || command === "help") {
    printUsage();
  } else if (command === "setup") {
    const portable = rest.includes("--portable");
    if (rest.some((value) => value !== "--portable")) throw new Error("Usage: hybrid setup [--portable]");
    await runSetup(process.cwd(), { portable });
  } else if (command === "status") {
    await runStatus();
  } else if (command === "benchmark") {
    if (rest.includes("--help") || rest.includes("-h")) printUsage();
    else await runBenchmarkCli(rest);
  } else if (command === "suite" || command === "benchmark-suite") {
    if (rest.includes("--help") || rest.includes("-h")) printUsage();
    else await runSuiteCli(rest);
  } else if (command === "pull") {
    const select = rest.includes("--select");
    const modelArgs = rest.filter((value) => value !== "--select");
    const model = modelArgs[0];
    if (model === undefined || modelArgs.length !== 1) throw new Error("Usage: hybrid pull <ollama-model> [--select]");
    const saved = await readSavedConfig();
    const installed = await pullOllamaModel(process.cwd(), model, saved?.local.ollamaHost);
    if (select) {
      if (saved === undefined) throw new Error(`Pulled ${model}, but this project has no configuration. Run \`hybrid setup\` to finish selection.`);
      const nativeContextWindow = installed.nativeContextWindow > 0 ? installed.nativeContextWindow : saved.local.nativeContextWindow;
      const contextWindow = Math.min(saved.local.contextWindow, nativeContextWindow);
      const maxOutputTokens = Math.min(saved.local.maxOutputTokens, contextWindow - 1);
      await writeSavedConfig({
        ...saved,
        local: {
          ...saved.local,
          model: `ollama/${installed.name}`,
          thinking: "off",
          contextWindow,
          maxOutputTokens,
          nativeContextWindow,
          capabilities: installed.capabilities,
        },
        worker: {
          ...saved.worker,
          compactionReserveTokens: Math.max(maxOutputTokens, Math.min(saved.worker.compactionReserveTokens, contextWindow - 1)),
          compactionKeepRecentTokens: Math.min(saved.worker.compactionKeepRecentTokens, contextWindow - 1),
        },
      });
      output.write(`Pulled and selected ${installed.name} with local reasoning off.\n`);
    } else {
      output.write(`Pulled ${installed.name}. Run \`hybrid setup\` to select it, or rerun with --select.\n`);
    }
  } else if (command === "chat") {
    await runChat(rest);
  } else if (command === "codex") {
    await ensurePortableSetup();
    await runCodexTui(process.cwd(), rest);
  } else if (command === "opencode") {
    await ensurePortableSetup();
    await runOpenCodeTui(process.cwd(), rest);
  } else {
    await runChat(command === undefined ? [] : [command, ...rest]);
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
