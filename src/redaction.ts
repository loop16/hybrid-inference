const REDACTION_MARKER = "[REDACTED]";

const SENSITIVE_KEY_SOURCE = [
  "client[_-]?secret",
  "api[_-]?key",
  "access[_-]?token",
  "refresh[_-]?token",
  "auth[_-]?token",
  "bearer[_-]?token",
  "private[_-]?key",
  "secret[_-]?(?:key|token|value)?",
  "password",
  "passwd",
  "database[_-]?url",
  "connection[_-]?string",
  "cookie[_-]?secret",
  "jwt[_-]?secret",
  "auth[_-]?secret",
].join("|");

const SENSITIVE_KEY = new RegExp(`^(?:${SENSITIVE_KEY_SOURCE})$`, "i");
const ASSIGNMENT_PREFIX = `(?:[\\"'\`]?)\\b(?:${SENSITIVE_KEY_SOURCE})\\b(?:[\\"'\`]?)\\s*(?::|=)\\s*`;
const QUOTED_ASSIGNMENT = new RegExp(`(${ASSIGNMENT_PREFIX})([\\"'\`])([^\\r\\n]*?)\\2`, "gi");
const UNQUOTED_ASSIGNMENT = new RegExp(`(${ASSIGNMENT_PREFIX})([^\\s,;}&\\]\\"'\`]+)`, "gi");
const QUERY_PARAMETER = new RegExp(`([?&](?:${SENSITIVE_KEY_SOURCE})=)([^&#\\s]+)`, "gi");
const COMMAND_ARGUMENT = new RegExp(`(--(?:${SENSITIVE_KEY_SOURCE.replaceAll("[_-]?", "[-_]?")})(?:=|\\s+))([^\\s]+)`, "gi");

const KNOWN_TOKEN_PATTERNS: RegExp[] = [
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g,
  /\bsk-[A-Za-z0-9_-]{20,}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}\b/g,
  /\bxox(?:a|b|p|r|s)-[A-Za-z0-9-]{16,}\b/g,
];

function isPlaceholder(value: string): boolean {
  const normalized = value.trim().replace(/^["'`]|["'`]$/g, "");
  return normalized.length === 0
    || normalized === REDACTION_MARKER
    || /^(?:null|undefined|true|false|none)$/i.test(normalized)
    || /^(?:process\.env|import\.meta\.env|Deno\.env|System\.getenv|os\.(?:getenv|environ)|env\.)/i.test(normalized)
    || /^\$\{[^}]+\}$/.test(normalized)
    || /^(?:your|example|sample|placeholder|replace|change)[_-]/i.test(normalized)
    || /^<[^>]+>$/.test(normalized);
}

/** Redact secret values while retaining key names, paths, line numbers, and
 * surrounding code so repository evidence remains useful. */
export function redactSensitiveText(value: string): { text: string; redactions: number } {
  let redactions = 0;
  const replaceValue = (prefix: string, secret: string, quote = "") => {
    if (isPlaceholder(secret)) return `${prefix}${quote}${secret}${quote}`;
    redactions += 1;
    return `${prefix}${quote}${REDACTION_MARKER}${quote}`;
  };

  let text = value.replace(
    /-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----[\s\S]*?-----END \1-----/g,
    (_match, label: string) => {
      redactions += 1;
      return `-----BEGIN ${label}-----\n${REDACTION_MARKER}\n-----END ${label}-----`;
    },
  );
  text = text.replace(QUOTED_ASSIGNMENT, (_match, prefix: string, quote: string, secret: string) => replaceValue(prefix, secret, quote));
  text = text.replace(UNQUOTED_ASSIGNMENT, (_match, prefix: string, secret: string) => replaceValue(prefix, secret));
  text = text.replace(QUERY_PARAMETER, (_match, prefix: string, secret: string) => replaceValue(prefix, secret));
  text = text.replace(COMMAND_ARGUMENT, (_match, prefix: string, secret: string) => replaceValue(prefix, secret));
  for (const pattern of KNOWN_TOKEN_PATTERNS) {
    text = text.replace(pattern, () => {
      redactions += 1;
      return REDACTION_MARKER;
    });
  }
  return { text, redactions };
}

/** Artifact/report defense in depth. Repository tool output is already
 * redacted, but this also protects sensitive object properties and strings
 * produced by a model or supplied through a context packet. */
export function redactSensitiveData(value: unknown, propertyName?: string): unknown {
  if (typeof value === "string") {
    if (propertyName !== undefined && SENSITIVE_KEY.test(propertyName) && !isPlaceholder(value)) return REDACTION_MARKER;
    return redactSensitiveText(value).text;
  }
  if (Array.isArray(value)) return value.map((entry) => redactSensitiveData(entry));
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, redactSensitiveData(entry, key)]));
}

export function isSensitivePropertyName(value: string): boolean {
  return SENSITIVE_KEY.test(value);
}
