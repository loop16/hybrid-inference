export type TaskKind = "lookup" | "trace" | "diagnosis" | "security" | "cache" | "architecture";

export interface EvidenceObligation {
  id: string;
  label: string;
  searchTerms: string[];
  coverageTerms?: string[];
}

export interface EvidenceBranch {
  id: string;
  label: string;
  objective: string;
  obligationIds: string[];
}

export interface EvidencePlan {
  taskKind: TaskKind;
  obligations: EvidenceObligation[];
  branches: EvidenceBranch[];
  route: "direct-candidate" | "local-single" | "local-fanout";
  features: {
    explicitPath: boolean;
    exactLookup: boolean;
    broadTrace: boolean;
    requestedCitations: boolean;
    termCount: number;
  };
}

export interface RouteRecommendation {
  action: "allow" | "takeover";
  confidence: number;
  reason: string;
}

const STOP_WORDS = new Set([
  "about", "after", "again", "also", "and", "before", "between", "both", "can", "cite", "cites", "citing",
  "becomes", "does", "each", "every", "exact", "explain", "file", "files", "flow", "follow", "for", "from", "have", "how", "include",
  "into", "line", "lines", "more", "need", "only", "path", "paths", "repository", "request", "should", "show", "stage",
  "start", "that", "the", "their", "then", "this", "through", "trace", "using", "what", "when", "where", "which", "with",
  "analyze", "behavior", "complete", "concrete", "detail", "distinguish", "focused", "identify", "including", "intended", "perform",
  "read", "readonly", "recommend", "remediation", "risk",
]);

function terms(value: string): string[] {
  return [...new Set(value.toLowerCase().match(/[a-z][a-z0-9_-]{2,}/g) ?? [])]
    .filter((term) => !STOP_WORDS.has(term))
    .slice(0, 18);
}

function includesAny(value: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(value));
}

const KIND_SIGNALS: ReadonlyArray<[TaskKind, readonly RegExp[]]> = [
  ["security", [/security/, /secret/, /vulnerab/, /bypass/, /access.control/, /authorization audit/]],
  ["cache", [/cache/, /ttl/, /invalidation/, /fallback/, /refresh/, /stale/]],
  ["diagnosis", [/diagnos/, /why (?:does|is|did)/, /root cause/, /bug/, /failure/]],
  ["architecture", [/architecture/, /pipeline/, /end.to.end/, /across .*system/, /generation.*storage/, /uploads?\b/, /consum/]],
  ["trace", [/trace/, /follow/, /lifecycle/, /from .* to /, /how .* becomes/]],
];

// Score every kind by distinct signals matched instead of first-match order:
// a lifecycle trace that mentions "payment failure" once is still a trace, and
// an end-to-end pipeline that mentions client caching is still architecture.
export function classifyTask(request: string): TaskKind {
  const lower = request.toLowerCase();
  let best: TaskKind = "lookup";
  let bestScore = 0;
  for (const [kind, patterns] of KIND_SIGNALS) {
    const score = patterns.filter((pattern) => pattern.test(lower)).length;
    if (score > bestScore) {
      best = kind;
      bestScore = score;
    }
  }
  return best;
}

function obligationsFor(kind: TaskKind, requestTerms: string[], request: string): EvidenceObligation[] {
  const core = requestTerms.slice(0, 10);
  const make = (id: string, label: string, extra: string[]): EvidenceObligation => ({
    id,
    label,
    // Put request-specific nouns before generic lifecycle verbs. Small local
    // models tend to copy the first terms into their search regex, and broad
    // verbs such as update/store/load otherwise drown central files in large
    // monorepos.
    searchTerms: [...new Set([...core, ...extra])].slice(0, 12),
    coverageTerms: [...new Set(extra)],
  });
  switch (kind) {
    case "security":
      return [
        make("entry", "entry points and trust boundary", ["auth", "middleware", "route"]),
        make("guard", "authorization and validation guards", ["authorize", "secret", "token", "paid"]),
        make("bypass", "bypasses, defaults, and exposed credentials", ["bypass", "demo", "admin", "credential"]),
        ...(/(?:client[-_ ]?secret|oauth.{0,40}secret|committed.{0,40}(?:credential|secret))/i.test(request)
          ? [make("secret-file", "credential files and committed secret material", ["client_secret", "oauth", "credential"])]
          : []),
      ];
    case "cache":
      return [
        make("key-read", "cache key and read hierarchy", ["cache", "key", "memory", "storage"]),
        make("write-refresh", "write, refresh, and invalidation", ["refresh", "invalidate", "ttl", "background"]),
        make("fallback", "filtering, timeout, and fallback behavior", ["fallback", "timeout", "filter", "storage"]),
      ];
    case "diagnosis":
      return [
        make("expected", "expected control path", ["handler", "route", "callback"]),
        make("failure", "failure conditions and error handling", ["error", "catch", "timeout", "return"]),
        make("counter", "fallbacks and counterevidence", ["fallback", "default", "retry"]),
      ];
    case "architecture":
      return [
        make("ingress", "ingress and data production", ["generate", "input", "upload", "source"]),
        make("transform", "transformation and persistence", ["transform", "store", "write", "cache"]),
        make("egress", "API and client consumption", ["route", "fetch", "hook", "client"]),
      ];
    case "trace":
      return [
        make("producer", "state producers and persistence", ["callback", "create", "update", "store"]),
        make("propagation", "state propagation and transformation", ["token", "session", "map", "load"]),
        make("consumer", "consumers and enforcement", ["middleware", "route", "guard", "reject"]),
      ];
    case "lookup":
      return [make("lookup", "exact requested definition or reference", core)];
  }
}

function branchesFor(kind: TaskKind, obligations: EvidenceObligation[]): EvidenceBranch[] {
  if (kind === "lookup") {
    return [{ id: "lookup", label: "exact lookup", objective: "Find only the exact requested definition or reference and its immediate context.", obligationIds: obligations.map((item) => item.id) }];
  }
  if (kind === "security") {
    return [
      { id: "guards", label: "guards and trust boundaries", objective: "Inspect entry points, authentication, authorization, validation, and trust boundaries.", obligationIds: ["entry", "guard"] },
      {
        id: "bypasses",
        label: "bypasses and secrets",
        objective: "Inspect bypasses, permissive defaults, demo/admin exceptions, credential files, and secret handling. Do not expose secret values.",
        obligationIds: obligations.filter((obligation) => obligation.id === "bypass" || obligation.id === "secret-file").map((obligation) => obligation.id),
      },
    ];
  }
  if (kind === "cache") {
    return [
      { id: "cache-core", label: "cache lifecycle", objective: "Trace cache keys, read/write hierarchy, TTL, refresh, and invalidation.", obligationIds: ["key-read", "write-refresh"] },
      { id: "cache-failure", label: "cache failure behavior", objective: "Trace filtering, timeouts, stale data, fallbacks, and failure handling.", obligationIds: ["fallback"] },
    ];
  }
  if (kind === "diagnosis") {
    return [
      { id: "expected-failure", label: "expected and failing paths", objective: "Trace the expected path and every explicit failure condition with evidence.", obligationIds: ["expected", "failure"] },
      { id: "counterevidence", label: "counterevidence", objective: "Look for alternate paths, fallbacks, retries, and evidence that could disprove the leading diagnosis.", obligationIds: ["counter"] },
    ];
  }
  if (kind === "architecture") {
    return [
      { id: "upstream", label: "upstream pipeline", objective: "Trace ingress, generation, transformation, and persistence across languages or services.", obligationIds: ["ingress", "transform"] },
      { id: "downstream", label: "downstream consumers", objective: "Trace APIs, caches, clients, and downstream consumption including fallbacks.", obligationIds: ["egress"] },
    ];
  }
  return [
    { id: "state", label: "state production and propagation", objective: "Trace definitions, producers, persistence, callbacks, and state propagation.", obligationIds: ["producer", "propagation"] },
    { id: "enforcement", label: "state consumption and enforcement", objective: "Trace consumers, routes, middleware, enforcement, exceptions, and rejection behavior.", obligationIds: ["consumer"] },
  ];
}

const FRAMEWORK_NAMES = new Set(["next.js", "node.js", "react.js", "vue.js", "three.js", "d3.js", "socket.io", "express.js"]);

// A dotted token only counts as a named source file when it contains a slash
// or is written entirely in lowercase; capitalized product names such as
// "Next.js" must not convert a broad request into a direct-candidate route.
function mentionsExplicitPath(request: string): boolean {
  const matches = request.match(/(?:^|[\s`])((?:\.{0,2}\/)?[\w@.-]+(?:\/[\w@.()[\]{}-]+)*\.[a-z0-9]{1,10})(?=$|[\s`,:;)])/gi) ?? [];
  return matches.some((raw) => {
    const token = raw.trim().replace(/^`/, "");
    if (FRAMEWORK_NAMES.has(token.toLowerCase())) return false;
    return token.includes("/") || token === token.toLowerCase();
  });
}

/** URL routes named in a request, e.g. /api/movers or /api/v1/ohlcv. These map
 * to source files by framework convention, so discovery must not depend on a
 * small model's search phrasing. */
export function extractRouteMentions(request: string): string[] {
  const matches = request.matchAll(/(?:^|[\s`"'(])(\/api(?:\/[\w[\].-]+)+)/gi);
  return [...new Set([...matches].map((match) => match[1]!.replace(/[.,;:!?)]+$/, "")))].slice(0, 4);
}

const CONCEPT_STOP_WORDS = new Set([
  "trace", "explain", "identify", "analyze", "start", "follow", "include", "cite", "exact", "files", "lines",
  "api", "apis", "the", "this", "that", "how", "what", "which", "where", "when", "and", "for", "with", "from",
  "into", "then", "must", "should", "every", "each", "distinguish", "recommend", "perform", "detail", "explainer",
]);

/**
 * Named symbols and product concepts in a request — `NextAuth`, `getToken`,
 * `useChartData`. Requests that name concepts instead of URL routes are the
 * ones where a worker's own search phrasing decides whether it ever finds the
 * subject file, so these are resolved deterministically before it searches.
 */
export function extractConceptMentions(request: string): string[] {
  const candidates = [
    // Backtick-quoted identifiers are explicit author intent.
    ...[...request.matchAll(/`([A-Za-z_][\w.]{2,})`/g)].map((match) => match[1]!),
    // CamelCase or PascalCase identifiers carry a capital after position zero.
    ...[...request.matchAll(/\b([A-Za-z][a-z0-9]*(?:[A-Z][a-z0-9]+)+)\b/g)].map((match) => match[1]!),
    // Fully capitalized acronyms such as JWT or OAuth tokens.
    ...[...request.matchAll(/\b([A-Z]{3,})\b/g)].map((match) => match[1]!),
  ];
  const seen = new Set<string>();
  const concepts: string[] = [];
  for (const candidate of candidates) {
    const normalized = candidate.replace(/[.,;:!?]+$/, "");
    const key = normalized.toLowerCase();
    if (normalized.length < 3 || CONCEPT_STOP_WORDS.has(key) || seen.has(key)) continue;
    seen.add(key);
    concepts.push(normalized);
  }
  return concepts.slice(0, 5);
}

export function buildEvidencePlan(request: string): EvidencePlan {
  const lower = request.toLowerCase();
  const taskKind = classifyTask(request);
  const requestTerms = terms(request);
  const explicitPath = mentionsExplicitPath(request);
  const exactLookup = taskKind === "lookup" && includesAny(lower, [/which file/, /what line/, /where is/, /find (?:the )?(?:definition|symbol)/]);
  const broadTrace = taskKind !== "lookup";
  const requestedCitations = /cite|citation|file.*line|path.*line/.test(lower);
  const obligations = obligationsFor(taskKind, requestTerms, request);
  const branches = branchesFor(taskKind, obligations);
  return {
    taskKind,
    obligations,
    branches,
    route: exactLookup || explicitPath ? "direct-candidate" : branches.length > 1 ? "local-fanout" : "local-single",
    features: { explicitPath, exactLookup, broadTrace, requestedCitations, termCount: requestTerms.length },
  };
}

/** High-confidence, zero-token routes. Ambiguous requests return undefined and
 * are delegated to the local sidecar model. */
export function recommendRoute(plan: EvidencePlan): RouteRecommendation | undefined {
  if (plan.features.exactLookup || (plan.features.explicitPath && plan.taskKind === "lookup")) {
    return { action: "allow", confidence: 0.98, reason: "Explicit exact lookup is cheaper as one guarded frontier operation." };
  }
  if (plan.features.broadTrace && plan.features.requestedCitations && plan.route === "local-fanout") {
    return { action: "takeover", confidence: 0.94, reason: `Multi-stage ${plan.taskKind} request with citations benefits from local evidence fan-out.` };
  }
  if ((plan.taskKind === "security" || plan.taskKind === "architecture" || plan.taskKind === "cache") && plan.route === "local-fanout") {
    return { action: "takeover", confidence: 0.91, reason: `${plan.taskKind} task requires coverage across multiple evidence obligations.` };
  }
  return undefined;
}

export function buildCoverageRepairQuery(
  obligations: readonly EvidenceObligation[],
  missingIds: readonly string[],
): string | undefined {
  const terms = [...new Set(obligations
    .filter((obligation) => missingIds.includes(obligation.id))
    .flatMap((obligation) => ((obligation.coverageTerms?.length ?? 0) > 0 ? obligation.coverageTerms! : obligation.searchTerms)))]
    .filter((term) => /^[a-z0-9_-]{3,}$/i.test(term))
    .slice(0, 12);
  return terms.length > 0 ? terms.join("|") : undefined;
}
