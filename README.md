# Hybrid Inference Harness

A hybrid inference harness that keeps planning and judgment in a frontier TUI while a local evidence controller handles bounded computer access. The original reference host is Pi; initial native adapters now support Codex and OpenCode without using MCP as the controller architecture. High-confidence routes use zero-token rules; ambiguous routes are judged by an Ollama sidecar observing exposed reasoning summaries and proposed semantic operations.

There are no hardcoded model choices. The first-run setup reads Pi's current `openai-codex` catalog, discovers models already installed in Ollama, and asks you to choose both. It writes only non-secret project settings to `.hybrid/config.json`.

## One command owns the runtime

The repository includes a standalone launcher that does not require `pnpm` in the target project's terminal. Run it while standing in the repository you want Hybrid to inspect:

```bash
"/Users/orlandocantoni/Documents/Hybrid Inference/hybrid" setup
"/Users/orlandocantoni/Documents/Hybrid Inference/hybrid" chat
```

The launcher preserves the current directory, finds a working Node runtime, and runs the prebuilt harness from this repository. `pnpm` is needed only for harness development or rebuilding from source.

Setup does all of the following through one interface:

- finds Ollama in `PATH`, Homebrew, or the macOS application bundle;
- starts `ollama serve` if it is not already running;
- discovers installed local models and their reported capabilities/context sizes;
- lists the frontier models currently exposed by Pi's ChatGPT OAuth provider;
- asks for explicit model, reasoning, context, compaction, command, and output limits;
- runs ChatGPT OAuth when credentials are not already configured;
- stops Ollama on exit only when the harness started it.

If `pnpm` is installed, these shorter development commands are equivalent:

```bash
pnpm hybrid chat
```

Or run one request:

```bash
pnpm hybrid chat "Find where authentication state is updated and explain the flow"
```

`pnpm start` is an alias for `pnpm hybrid chat`. The built package also exposes a `hybrid` executable.

Check everything without starting Ollama:

```bash
pnpm hybrid status
```

## Codex and OpenCode TUIs

Portable hosts keep Pi only as the isolated local Ollama runtime. The frontier conversation, model selection, rendering, and authentication remain owned by the selected TUI. Configure only the local controller policy when a project has not already been set up:

```bash
"/Users/orlandocantoni/Documents/Hybrid Inference/hybrid" setup --portable
```

Then launch either installed TUI:

```bash
"/Users/orlandocantoni/Documents/Hybrid Inference/hybrid" codex
"/Users/orlandocantoni/Documents/Hybrid Inference/hybrid" opencode
```

Neither command overwrites the host installation:

- The Codex launcher resolves the installed `codex` executable on every run, verifies that its generated app-server schema still contains the experimental dynamic-tool protocol, and places a localhost proxy between the TUI and app-server. Hybrid calls appear as nested native tool rows: they animate while active and retain a compact model/route/result line when complete. Use `HYBRID_CODEX_BIN` to select another Codex binary.
- The OpenCode launcher resolves the installed `opencode` executable on every run and loads Hybrid from a temporary config/plugin directory that is deleted on exit. Project and global OpenCode files are not edited. Use `HYBRID_OPENCODE_BIN` to select another OpenCode binary.

Both adapters use the same `PortableHybridService`: per-turn routing, local worker fan-out, evidence verification, deterministic coverage repair, redaction, operation budgets, and exact follow-up. They do not run a Hybrid MCP server. The OpenCode adapter uses native custom tools and reasoning-part events. The Codex adapter uses app-server reasoning notifications and client-provided dynamic tools.

Codex displays Hybrid activity by mirroring each dynamic call into a native nested tool row: the row stays in progress above the composer while the controller runs, shows compact truthful arguments, then resolves with an indented `└` result. Exhausted operation limits are rendered as non-success states instead of successful calls. Hybrid does not inject warning banners or copy controller telemetry into the assistant response.
Detailed routing, local-token, coverage, and latency telemetry remains available in Hybrid artifacts and benchmark reports instead of occupying the conversation transcript.

`list_source_files` reports exact byte sizes and can sort largest-first with `sortBy: "size"`, allowing size questions to complete in one repository operation. Numbered reads use physical source-line counts and do not treat a trailing newline as an extra line.

This first portable milestone intentionally implements the measured default, `tool-boundary` interception. Pi remains the reference implementation for the experimental `abort-resume` mode. Codex dynamic tools are experimental, so the launcher feature-detects them rather than assuming a particular installed version. OpenCode plugin dependencies are currently tested against `1.18.4`; a newer OpenCode installation is not overwritten, but a breaking plugin API change may require an adapter update.

For now, start a new Codex thread through the proxied TUI. App-server registers client-provided dynamic tools on `thread/start`; restored-thread registration needs a separate compatibility path before resume/fork can be treated as supported.

## A/B token benchmark

Run the same repository question through two fresh sessions:

```bash
"/Users/orlandocantoni/Documents/Hybrid Inference/hybrid" benchmark --runs 3 \
  "Find the authentication flow and cite the relevant files and lines"
```

The direct baseline gives the selected frontier model the guarded repository tools. In the hybrid variant, the evidence controller starts concurrently on the first exposed reasoning-summary delta. Explicit lookups and clearly broad traces can route without an LLM call; ambiguous cases use the local sidecar. A planning verdict is consumed by the first operation only, and late verdicts are superseded. Both variants use the same frontier model, reasoning level, prompt, operation limit, output limit, and empty starting history. With multiple runs, their execution order alternates.

The terminal summary reports direct frontier tokens, hybrid frontier tokens, local tokens, elapsed time, local critical-path blocking, and both total and non-cache token differences. Cache reads are shown separately because they are not equivalent to newly processed input. Failed or empty-answer pairs are excluded from aggregate savings. A full JSON report under `.hybrid/benchmarks/` includes tool counts, errors, summed worker compute, critical-path time, literal operation type/bytes/redaction counts, and both answers. Compare answer correctness before interpreting lower frontier usage as an improvement.

### Scored benchmark suites

For cross-file tasks, put a version-1 manifest at `.hybrid/benchmark-suite.json` in the target repository and run:

```bash
"/Users/orlandocantoni/Documents/Hybrid Inference/hybrid" suite
"/Users/orlandocantoni/Documents/Hybrid Inference/hybrid" suite --case paid-access-chain
"/Users/orlandocantoni/Documents/Hybrid Inference/hybrid" suite --runs 3
```

Each case declares its difficulty, prompt, operation/output budgets, alternative acceptable evidence paths, required concepts, forbidden claims, citation minimum, and passing score. The runner independently scores direct and hybrid answers, verifies cited files and line numbers against the repository, reports missing evidence, and stores the complete result under `.hybrid/benchmarks/suites/`. Use `--file PATH` to select a different manifest.

Reports separate all attempts, operational pairs, and quality-qualified pairs where both answers pass. Headline savings use the quality-qualified cohort. To isolate controller features:

```bash
hybrid suite --case paid-access-chain --ablation no-followup
hybrid suite --case paid-access-chain --ablation single-worker
hybrid suite --case paid-access-chain --ablation cold-start
```

Add `--judge` to also grade every answer with the configured local model. The judge receives bounded repository excerpts for fact checking and returns a 0-100% score, pass/fail verdict, and missing evidence groups. It never affects deterministic pass/fail.

After a takeover, the verifier first performs at most one zero-model-token search when a concrete evidence obligation is still missing. One frontier follow-up per turn (`worker.maxFollowUpDelegations`, default 1) can then fill a remaining specific gap. The harness replays that exact guarded semantic operation instead of asking another model to reinterpret it. After that budget, guarded operations run directly under the frontier operation cap.

The QPP development suite currently exercises five harder task shapes: a paid-access trace, Stripe lifecycle analysis, Python-to-Next-to-React OHLCV flow, movers cache/fallback diagnosis, and an access-control security audit. These are architecture and diagnosis tasks rather than single-file lookups.

For a speed-first worker, the setup wizard suggests one delegation, local reasoning `off`, an 8K context, a 768-token output cap, two semantic repository operations, and bounded evidence. Download another model without manually managing Ollama:

```bash
"/Users/orlandocantoni/Documents/Hybrid Inference/hybrid" pull qwen3:4b-instruct-2507-q4_K_M --select
```

The current tested default is [`qwen3:4b-instruct-2507-q4_K_M`](https://ollama.com/library/qwen3%3A4b-instruct-2507-q4_K_M). LFM2.5 generated tokens faster on the test Mac, but repeatedly malformed tool arguments and was slower end-to-end for this harness.

## Architecture

```text
Codex TUI -> localhost app-server proxy -> dynamic Hybrid tools ┐
                                                               ├-> PortableHybridService
OpenCode TUI -> native Hybrid plugin -> custom Hybrid tools ----┘      |
                                                                      +-> zero-token route
                                                                      |   or Ollama sidecar
                                                                      +-> bounded repository operations
                                                                      +-> isolated local worker fan-out
                                                                      +-> verified evidence + exact follow-up

Pi frontier session -> original HybridHarness -----------------------> same policy concepts
                                                                      plus experimental abort-resume
```

The Codex proxy and OpenCode plugin are thin protocol translations. Host-neutral routing and evidence behavior lives in `PortableHybridService`; the repository operation names, argument types, and JSON schemas live in one shared contract. MCP is not in the execution path.

There are two explicit interruption modes:

- `tool-boundary` (default): race the local decision against frontier planning and apply it before computer access. This avoids discarding a charged frontier generation.
- `abort-resume` (experimental): abort the active frontier generation as soon as the local judge requests takeover, then resume after local exploration. This is a true mid-generation preemption but measured substantially higher frontier traffic because the aborted input is still counted and the resumed turn sends context again.

These values, the judge timeout, and the number of exposed reasoning characters required before starting are persisted under `sidecar` in `.hybrid/config.json` and shown by `hybrid status` and `/context`.

The repository interface is semantic rather than shell-shaped: bounded concept search, symbol definitions, exact references, import tracing, ranked source-file listing, shared-range reads, and individual line-span reads. Search results prioritize source files whose paths match query concepts. Models do not construct shell pipelines or choose executables.

## Local context policy

Neither the judge nor the local worker inherits the supervisor conversation, and neither keeps chat history between user turns. Every local session receives only:

1. the fixed read-only worker policy;
2. the current user request, the bounded exposed reasoning summary, and the proposed operation for the judge; or an explicit objective, scope, constraints, and optional evidence packet for the worker;
3. tool calls and results generated inside that isolated local run.

Project context files, skills, extensions, prompt templates, and prior local sessions are not loaded. Harness state, hidden agent worktrees, dependency trees, and generated build output are excluded from repository tools even when a model supplies a catch-all glob. The setup wizard persists these visible limits:

- local context window and maximum final-output tokens;
- compaction reserve and amount of recent tool evidence retained;
- maximum commands, bytes returned per command, and wall-clock time;
- maximum summary characters returned to the frontier.

Use `/context` during chat or `hybrid status` to inspect the active policy. Full worker transcripts and policy metadata are stored under `.hybrid/artifacts/`. Tool evidence is checked against the actual file and line, assigned to task-specific obligations, deduplicated, and returned to the frontier as a bounded verified ledger. The ledger reserves room for every obligation before adding extra claims, and a covered/missing checklist is part of the frontier synthesis packet.

## Token-cost expectation

Results depend on task shape and answer quality. In the latest valid QPP paid-access integration run, both modes scored 92%. Hybrid used 10,366 frontier tokens versus 19,411 direct, plus 15,399 local tokens, and took 83.5s versus 52.8s. Its high-confidence route used zero local tokens, and its exact follow-up completed in 9ms without another model call. This prioritizes evidence quality; ablations are provided to measure the latency/token tradeoff. ChatGPT OAuth uses subscription access rather than API-key billing, so reports measure model traffic rather than inventing a dollar cost.

## Security boundary

This version is intentionally read-only and does not invoke a shell. Reads are resolved and containment-checked against the project root; parent traversal and filesystem escape are blocked. A leading slash is treated as project-root-relative to tolerate weak-model path formatting. Mandatory search exclusions are applied after caller globs, so `.hybrid`, `.claude`, `.codex`, `.git`, generated builds, dependencies, virtual environments, and caches cannot be re-included by `**/*`.

Repository output is redacted before either model receives it. Sensitive key assignments, query/CLI parameters, private-key blocks, and common provider token shapes retain their key names and line numbers but replace values with `[REDACTED]`. Artifact serialization applies a second recursive redaction pass. This is defense in depth, not a substitute for keeping real credentials out of source control; unknown secret formats can still require a project-specific forbidden pattern.

It is still a prototype, not a complete sandbox. The local worker process runs as the current operating-system user, and repository Git configuration or replaced command binaries could affect behavior. Before enabling write tools or using untrusted repositories, put the worker in a container or OS sandbox with explicit mounts and resource limits.

## Development

```bash
pnpm check
pnpm test
pnpm build
```

The current implementation has 69 automated tests covering configuration, routing, the portable operation contract, Codex protocol bridging, evidence verification, balanced evidence handoff, redaction, repository-boundary exclusions, semantic operations, sidecar/judge parsing, scoring, empty-provider responses, and timeout behavior.
