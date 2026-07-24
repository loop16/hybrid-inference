import { readFile, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import type { EvidenceObligation } from "./controller.js";
import { isExcludedProjectPath } from "./repository-tools.js";
import { redactSensitiveText } from "./redaction.js";

export interface EvidenceClaim {
  id: string;
  path: string;
  line: number;
  text: string;
  verified: boolean;
  source: "search" | "read" | "follow-up";
  obligationIds: string[];
}

export interface EvidenceCoverage {
  covered: string[];
  missing: string[];
  ratio: number;
}

export interface CitationVerification {
  total: number;
  verified: number;
  invalid: string[];
}

const EVIDENCE_LINE = /^(?:\(file excerpt truncated\)\s*)?(.+):(\d+):(.*)$/;
const FILE_HEADING = /^(?:\(file excerpt truncated\)\s*)?(.+):(\d+)-(\d+)$/;
const NUMBERED_SOURCE_LINE = /^(\d+):\s?(.*)$/;

function normalizeEvidencePath(value: string): string {
  return value.trim().replace(/^\.\//, "").replaceAll("\\", "/");
}

async function resolveExistingPath(cwd: string, requested: string): Promise<string | undefined> {
  const root = await realpath(cwd);
  const normalized = normalizeEvidencePath(requested);
  if (isExcludedProjectPath(normalized)) return undefined;
  const variants = [normalized];
  const segments = normalized.split("/");
  if (segments.length > 1) variants.push(segments.slice(1).join("/"));
  for (const variant of variants) {
    try {
      const target = await realpath(path.resolve(root, variant));
      if (target === root || target.startsWith(`${root}${path.sep}`)) return target;
    } catch {
      // Try the next project-relative variant.
    }
  }
  // Package-relative citations are common in monorepos. Resolve them only
  // when exactly one top-level package contains the suffix.
  try {
    const matches: string[] = [];
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      try {
        const target = await realpath(path.resolve(root, entry.name, normalized));
        if (target.startsWith(`${root}${path.sep}`)) matches.push(target);
      } catch {
        // Not present in this package.
      }
    }
    if (matches.length === 1) return matches[0];
  } catch {
    // Keep the citation invalid when package discovery fails.
  }
  return undefined;
}

function assignObligations(pathValue: string, text: string, obligations: readonly EvidenceObligation[]): string[] {
  const haystack = `${pathValue} ${text}`.toLowerCase();
  return obligations
    .filter((obligation) => ((obligation.coverageTerms?.length ?? 0) > 0 ? obligation.coverageTerms! : obligation.searchTerms)
      .some((term) => haystack.includes(term.toLowerCase())))
    .map((obligation) => obligation.id);
}

export async function evidenceClaimsFromText(
  cwd: string,
  value: string,
  obligations: readonly EvidenceObligation[] = [],
  source: EvidenceClaim["source"] = "search",
  maxClaims = 100,
): Promise<EvidenceClaim[]> {
  const parsed: Array<{ path: string; line: number; text: string }> = [];
  const seen = new Set<string>();
  let currentPath: string | undefined;
  for (const rawLine of value.split(/\r?\n/)) {
    const heading = rawLine.match(FILE_HEADING);
    if (heading !== null) {
      currentPath = normalizeEvidencePath(heading[1]!);
      continue;
    }
    const match = rawLine.match(EVIDENCE_LINE);
    const numbered = currentPath === undefined ? null : rawLine.match(NUMBERED_SOURCE_LINE);
    if (match === null && numbered === null) continue;
    const evidencePath = match === null ? currentPath! : normalizeEvidencePath(match[1]!);
    const line = Number.parseInt((match === null ? numbered![1] : match[2])!, 10);
    if (!Number.isSafeInteger(line) || line < 1) continue;
    const key = `${evidencePath.toLowerCase()}:${line}`;
    if (seen.has(key)) continue;
    seen.add(key);
    parsed.push({ path: evidencePath, line, text: (match === null ? numbered![2] : match[3])!.trim() });
    if (parsed.length >= maxClaims) break;
  }

  const fileCache = new Map<string, string[] | undefined>();
  const claims: EvidenceClaim[] = [];
  for (const entry of parsed) {
    let lines = fileCache.get(entry.path);
    if (!fileCache.has(entry.path)) {
      const target = await resolveExistingPath(cwd, entry.path);
      if (target === undefined) lines = undefined;
      else {
        try {
          lines = (await readFile(target, "utf8")).split(/\r?\n/);
        } catch {
          lines = undefined;
        }
      }
      fileCache.set(entry.path, lines);
    }
    const actual = lines?.[entry.line - 1]?.trim();
    const redactedActual = actual === undefined ? undefined : redactSensitiveText(actual).text;
    const normalizedExpected = entry.text.replace(/\\n/g, "").trim();
    const verified = redactedActual !== undefined && (normalizedExpected.length === 0
      || redactedActual === normalizedExpected
      || redactedActual.includes(normalizedExpected)
      || normalizedExpected.includes(redactedActual));
    claims.push({
      id: `${entry.path}:${entry.line}`,
      path: entry.path,
      line: entry.line,
      text: entry.text,
      verified,
      source,
      obligationIds: assignObligations(entry.path, entry.text, obligations),
    });
  }
  return claims;
}

export function mergeEvidenceClaims(...groups: readonly EvidenceClaim[][]): EvidenceClaim[] {
  const merged = new Map<string, EvidenceClaim>();
  for (const claim of groups.flat()) {
    const key = claim.id.toLowerCase();
    const existing = merged.get(key);
    if (existing === undefined) merged.set(key, { ...claim, obligationIds: [...claim.obligationIds] });
    else {
      existing.verified ||= claim.verified;
      existing.obligationIds = [...new Set([...existing.obligationIds, ...claim.obligationIds])];
      if (existing.text.length < claim.text.length) existing.text = claim.text;
    }
  }
  return [...merged.values()];
}

export function assessCoverage(obligations: readonly EvidenceObligation[], claims: readonly EvidenceClaim[]): EvidenceCoverage {
  const verified = claims.filter((claim) => claim.verified);
  const covered = obligations
    .filter((obligation) => verified.some((claim) => claim.obligationIds.includes(obligation.id)))
    .map((obligation) => obligation.id);
  const missing = obligations.map((item) => item.id).filter((id) => !covered.includes(id));
  return { covered, missing, ratio: obligations.length === 0 ? 1 : covered.length / obligations.length };
}

function rankedClaims(claims: readonly EvidenceClaim[], obligations: readonly EvidenceObligation[]): EvidenceClaim[] {
  const verified = claims.filter((claim) => claim.verified);
  const selected: EvidenceClaim[] = [];
  const seen = new Set<string>();
  const add = (claim: EvidenceClaim | undefined) => {
    if (claim === undefined || seen.has(claim.id.toLowerCase())) return;
    seen.add(claim.id.toLowerCase());
    selected.push(claim);
  };
  const score = (claim: EvidenceClaim, obligation: EvidenceObligation) => {
    const pathValue = claim.path.toLowerCase();
    const textValue = claim.text.toLowerCase();
    const terms = [...new Set([...(obligation.coverageTerms ?? []), ...obligation.searchTerms])].map((term) => term.toLowerCase());
    return terms.reduce((total, term) => total + (pathValue.includes(term) ? 4 : 0) + (textValue.includes(term) ? 1 : 0), 0)
      + (claim.source === "read" ? 2 : claim.source === "follow-up" ? 1 : 0);
  };

  // First guarantee one representative per obligation, then a second distinct
  // path per obligation. Only after that may arrival-order evidence consume the
  // remaining character budget.
  for (let pass = 0; pass < 2; pass += 1) {
    for (const obligation of obligations) {
      const candidates = verified
        .filter((claim) => claim.obligationIds.includes(obligation.id) && !seen.has(claim.id.toLowerCase()))
        .sort((left, right) => score(right, obligation) - score(left, obligation)
          || left.path.split("/").length - right.path.split("/").length
          || left.line - right.line);
      const previouslyUsedPaths = new Set(selected
        .filter((claim) => claim.obligationIds.includes(obligation.id))
        .map((claim) => claim.path.toLowerCase()));
      add(candidates.find((claim) => !previouslyUsedPaths.has(claim.path.toLowerCase())) ?? candidates[0]);
    }
  }
  for (const claim of verified) add(claim);
  return selected;
}

export function formatEvidenceLedger(
  claims: readonly EvidenceClaim[],
  maxChars = 4_000,
  obligations: readonly EvidenceObligation[] = [],
): string {
  const output: string[] = [];
  let used = 0;
  const obligationLabels = new Map(obligations.map((obligation) => [obligation.id, obligation.label]));
  for (const claim of rankedClaims(claims, obligations)) {
    const labels = claim.obligationIds
      .map((id) => obligationLabels.get(id) ?? id)
      .filter((label, index, values) => values.indexOf(label) === index);
    const obligationText = labels.length > 0 ? ` [${labels.join("; ")}]` : "";
    const boundedClaim = claim.text.length > 180 ? `${claim.text.slice(0, 179)}…` : claim.text;
    const line = `${claim.path}:${claim.line}${obligationText} — ${boundedClaim}`;
    if (used + line.length + 1 > maxChars) continue;
    output.push(line);
    used += line.length + 1;
  }
  return output.join("\n");
}

export function formatCoverageChecklist(
  obligations: readonly EvidenceObligation[],
  claims: readonly EvidenceClaim[],
  maxChars = 1_000,
): string {
  const verified = claims.filter((claim) => claim.verified);
  const lines = obligations.map((obligation) => {
    const matches = rankedClaims(verified.filter((claim) => claim.obligationIds.includes(obligation.id)), [obligation]);
    const paths = [...new Set(matches.slice(0, 2).map((claim) => `${claim.path}:${claim.line}`))];
    return paths.length > 0
      ? `COVERED — ${obligation.label}: ${paths.join(", ")}`
      : `MISSING — ${obligation.label}`;
  });
  const output: string[] = [];
  let used = 0;
  for (const line of lines) {
    if (used + line.length + 1 > maxChars) break;
    output.push(line);
    used += line.length + 1;
  }
  return output.join("\n");
}

const ANSWER_CITATION = /(?:^|[`\s(])((?:[\w@./()[\]-]+\.[a-z0-9]+)|(?:[\w@()[\]-]+(?:\/[\w@.()[\]-]+)+)|(?:makefile|dockerfile|rakefile|gemfile|procfile|justfile|caddyfile|vagrantfile)):(\d+)/gim;

/** Rewrite `[label](path#L12)` links to `path:12` so a short label such as
 * `route.ts:78` is scanned with its fully qualified link target. */
function canonicalizeAnswerLinks(answer: string): string {
  return answer.replace(
    /\[[^\]]*?`?[^`\]]+:(\d+)(?:-\d+)?`?\]\(([^)#]+)#L\d+(?:-L\d+)?\)/gi,
    (_full, line: string, target: string) => `${target}:${line}`,
  );
}

export interface AnswerCoverage {
  /** Obligations the evidence verified and the answer cites. */
  reflected: string[];
  /** Obligations the evidence verified but the answer never cites — the
   * frontier had the material and dropped it. These are repairable. */
  unaddressed: string[];
  /** Obligations no verified evidence supports. Asking the frontier to cite
   * these would invite invention, so they are reported but never repaired. */
  unsupported: string[];
  ratio: number;
}

function samePathFamily(citedPath: string, claimPath: string): boolean {
  const cited = citedPath.toLowerCase().replace(/^[([]+/, "");
  const claim = claimPath.toLowerCase();
  if (cited === claim || claim.endsWith(`/${cited}`) || cited.endsWith(`/${claim}`)) return true;
  // Answers routinely shorten repeat citations to a bare file name under a
  // fully qualified heading; treat that as the same file. A false match only
  // means the answer is not nagged about an obligation, which is the safe
  // direction for a repair prompt.
  return path.basename(cited) === path.basename(claim);
}

/**
 * Coverage measured over the ANSWER rather than the evidence ledger. Ledger
 * coverage only proves a worker found the material; this proves the final
 * answer actually used it.
 */
export function assessAnswerCoverage(
  answer: string,
  obligations: readonly EvidenceObligation[],
  claims: readonly EvidenceClaim[],
): AnswerCoverage {
  const citedPaths = [...new Set(
    [...canonicalizeAnswerLinks(answer).matchAll(ANSWER_CITATION)].map((match) => normalizeEvidencePath(match[1]!)),
  )];
  const verified = claims.filter((claim) => claim.verified);
  const reflected: string[] = [];
  const unaddressed: string[] = [];
  const unsupported: string[] = [];
  for (const obligation of obligations) {
    const supporting = verified.filter((claim) => claim.obligationIds.includes(obligation.id));
    if (supporting.length === 0) {
      unsupported.push(obligation.id);
      continue;
    }
    const cited = supporting.some((claim) => citedPaths.some((citedPath) => samePathFamily(citedPath, claim.path)));
    (cited ? reflected : unaddressed).push(obligation.id);
  }
  const repairable = reflected.length + unaddressed.length;
  return { reflected, unaddressed, unsupported, ratio: repairable === 0 ? 1 : reflected.length / repairable };
}

/** Best verified `path:line` pointers for an obligation, for a repair prompt. */
export function evidencePointersFor(
  obligationId: string,
  obligations: readonly EvidenceObligation[],
  claims: readonly EvidenceClaim[],
  limit = 3,
): string[] {
  const obligation = obligations.find((entry) => entry.id === obligationId);
  const supporting = claims.filter((claim) => claim.verified && claim.obligationIds.includes(obligationId));
  const ranked = obligation === undefined ? supporting : rankedClaims(supporting, [obligation]);
  return [...new Set(ranked.map((claim) => `${claim.path}:${claim.line}`))].slice(0, limit);
}

export async function verifyAnswerCitations(cwd: string, answer: string): Promise<CitationVerification> {
  // Canonicalize Markdown line links before scanning their labels. A short
  // label such as `route.ts:78` is unambiguous when its link target contains
  // the full package-relative path.
  const canonical = answer.replace(
    /\[[^\]]*?`?[^`\]]+:(\d+)(?:-\d+)?`?\]\(([^)#]+)#L\d+(?:-L\d+)?\)/gi,
    (_full, line: string, target: string) => `${target}:${line}`,
  );
  const citations = [...canonical.matchAll(ANSWER_CITATION)].map((match) => ({ path: match[1]!, line: Number.parseInt(match[2]!, 10) }));
  const unique = [...new Map(citations.map((entry) => [`${entry.path.toLowerCase()}:${entry.line}`, entry])).values()];

  // Resolve every distinct cited path once, in three tiers: as written, with a
  // leading prose parenthesis stripped (the path class must keep "(" for Next.js
  // route groups such as (app)/layout.tsx), and as a suffix of another path the
  // same answer resolved in full — answers commonly shorten repeat citations to
  // `route.ts:15` under a full-path heading.
  // A leading "(" or "[" is prose or markdown-link punctuation unless its
  // closing bracket appears before the first slash, which marks a genuine
  // path segment such as (app)/layout.tsx or [...nextauth]/route.ts.
  const stripLeadingPunctuation = (value: string): string => {
    let candidate = value;
    while (candidate.startsWith("(") || candidate.startsWith("[")) {
      const close = candidate.startsWith("(") ? ")" : "]";
      const firstClose = candidate.indexOf(close, 1);
      const firstSlash = candidate.indexOf("/");
      if (firstClose !== -1 && (firstSlash === -1 || firstClose < firstSlash)) break;
      candidate = candidate.slice(1);
    }
    return candidate;
  };
  const resolved = new Map<string, string | undefined>();
  for (const citation of unique) {
    if (resolved.has(citation.path)) continue;
    let target = await resolveExistingPath(cwd, citation.path);
    if (target === undefined) {
      const stripped = stripLeadingPunctuation(citation.path);
      if (stripped !== citation.path) target = await resolveExistingPath(cwd, stripped);
    }
    resolved.set(citation.path, target);
  }
  const fullTargets = [...new Set([...resolved.values()].filter((value): value is string => value !== undefined))];
  const matchesSuffix = (target: string, suffix: string) =>
    target.toLowerCase().endsWith(`${path.sep}${suffix.toLowerCase().replaceAll("/", path.sep)}`);
  const ambiguous = new Set<string>();
  for (const [cited, target] of resolved) {
    if (target !== undefined) continue;
    const suffix = stripLeadingPunctuation(normalizeEvidencePath(cited));
    const inAnswer = fullTargets.filter((full) => matchesSuffix(full, suffix));
    if (inAnswer.length === 1) {
      resolved.set(cited, inAnswer[0]);
      continue;
    }
    const inRepo = (await listRepositoryFiles(cwd)).filter((full) => matchesSuffix(full, suffix));
    if (inRepo.length === 1) resolved.set(cited, inRepo[0]);
    else if (inRepo.length > 1) ambiguous.add(cited);
  }

  const invalid: string[] = [];
  let verified = 0;
  let unverifiable = 0;
  for (const citation of unique) {
    const target = resolved.get(citation.path);
    if (target === undefined) {
      // Shorthand that matches several repository files cannot be checked, but
      // it is not evidence of fabrication; only a path with a directory
      // component that matches nothing at all counts against the answer.
      if (!ambiguous.has(citation.path) && citation.path.includes("/")) invalid.push(`${citation.path}:${citation.line}`);
      else unverifiable += 1;
      continue;
    }
    try {
      const lineCount = (await readFile(target, "utf8")).split(/\r?\n/).length;
      if (citation.line <= lineCount) verified += 1;
      else invalid.push(`${citation.path}:${citation.line}`);
    } catch {
      invalid.push(`${citation.path}:${citation.line}`);
    }
  }
  return { total: unique.length - unverifiable, verified, invalid };
}

const repositoryFileCache = new Map<string, Promise<string[]>>();

// One bounded recursive listing per repository root, shared across every
// citation check in a suite run.
function listRepositoryFiles(cwd: string): Promise<string[]> {
  let cached = repositoryFileCache.get(cwd);
  if (cached === undefined) {
    cached = (async () => {
      const skip = new Set(["node_modules", ".git", ".next", "dist", "build", ".hybrid", ".claude", ".codex", ".venv", "venv", "__pycache__", "coverage"]);
      const root = await realpath(cwd);
      const files: string[] = [];
      const queue = [root];
      while (queue.length > 0 && files.length < 30_000) {
        const directory = queue.pop()!;
        let entries;
        try {
          entries = await readdir(directory, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const entry of entries) {
          if (entry.isDirectory()) {
            if (!skip.has(entry.name) && !entry.name.startsWith(".")) queue.push(path.join(directory, entry.name));
          } else if (entry.isFile()) {
            files.push(path.join(directory, entry.name));
          }
        }
      }
      return files;
    })();
    repositoryFileCache.set(cwd, cached);
  }
  return cached;
}
