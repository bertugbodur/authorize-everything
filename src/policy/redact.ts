/**
 * Redaction (handoff §5.4). Every log line and error message passes through a Redactor
 * before it can reach Claude or a terminal. It masks:
 *   1. the exact values of known secrets (plus URL-encoded, JSON-escaped and base64 forms), and
 *   2. well-known token shapes (Bearer/Basic headers, EAA... tokens, JWTs, secret query params).
 */

export const REDACTED = "[REDACTED]";

/** Secrets shorter than this are not masked by value, to avoid shredding ordinary text. */
const MIN_SECRET_LENGTH = 4;

const PATTERNS: RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\bBasic\s+[A-Za-z0-9+/=]{8,}/gi,
  /\bEAA[A-Za-z0-9]{10,}/g, // Meta access tokens
  /\bIG[A-Za-z0-9]{2}[A-Za-z0-9_-]{30,}/g, // Instagram tokens
  /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g, // JWT
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g, // GitHub tokens
  /\bsk-[A-Za-z0-9_-]{20,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, // Slack tokens
  /\bAIza[A-Za-z0-9_-]{30,}/g, // Google API keys
  /\bTEST_TOKEN_[A-Za-z0-9_]+/g, // fake tokens used in tests, treated like real ones
];

/** Query-string / form / JSON style `name=value` or `"name":"value"` secrets. */
const KEYED_SECRET =
  /((?:access_token|refresh_token|id_token|client_secret|app_secret|appsecret_proof|api[_-]?key|apikey|token|secret|password|authorization|code_verifier)["']?\s*[=:]\s*["']?)([^&\s"',;}]+)/gi;

export interface Redactor {
  (text: string): string;
  /** Registers more secret values (e.g. after reading the vault). */
  add(...secrets: string[]): void;
}

function variantsOf(secret: string): string[] {
  const out = new Set<string>([secret]);
  out.add(encodeURIComponent(secret));
  out.add(JSON.stringify(secret).slice(1, -1));
  out.add(Buffer.from(secret, "utf8").toString("base64"));
  out.add(Buffer.from(secret, "utf8").toString("base64").replace(/=+$/, ""));
  out.add(Buffer.from(secret, "utf8").toString("base64url"));
  return [...out].filter((v) => v.length >= MIN_SECRET_LENGTH);
}

export function createRedactor(initialSecrets: Iterable<string> = []): Redactor {
  let needles: string[] = [];

  const rebuild = (all: Set<string>) => {
    // Longest first, so a secret that contains another is masked as a whole.
    needles = [...all].sort((a, b) => b.length - a.length);
  };
  const known = new Set<string>();
  const addAll = (secrets: Iterable<string>) => {
    for (const s of secrets) {
      if (typeof s === "string" && s.length >= MIN_SECRET_LENGTH) {
        for (const v of variantsOf(s)) known.add(v);
      }
    }
    rebuild(known);
  };
  addAll(initialSecrets);

  const redact = ((text: string): string => {
    let out = String(text);
    for (const needle of needles) out = out.split(needle).join(REDACTED);
    for (const pattern of PATTERNS) out = out.replace(pattern, REDACTED);
    out = out.replace(KEYED_SECRET, (_m, key: string) => `${key}${REDACTED}`);
    return out;
  }) as Redactor;
  redact.add = (...secrets: string[]) => addAll(secrets);
  return redact;
}
