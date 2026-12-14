import { fetch as undiciFetch } from "undici";
import { createRedactor, type Redactor } from "./redact.js";

/**
 * The single network helper (handoff §5.4). Every call to a provider goes through requestJson:
 *  - exact-match host lock, https only (plain http only for loopback test servers),
 *  - redirects are never followed blindly: a redirect to another host drops the request,
 *  - timeout and response size cap,
 *  - all error text is redacted and never contains headers.
 */

export type RequestErrorCode =
  | "invalid_url"
  | "host_not_allowed"
  | "insecure_scheme"
  | "redirect_blocked"
  | "timeout"
  | "network"
  | "too_large"
  | "http_error"
  | "invalid_json";

export class RequestError extends Error {
  constructor(
    readonly code: RequestErrorCode,
    message: string,
    readonly status?: number,
    /** From a Retry-After header, when the server sent one. */
    readonly retryAfterMs?: number,
    /** The safe subset of response headers of an HTTP error (e.g. rate-limit usage). */
    readonly headers?: Record<string, string>,
  ) {
    super(message);
    this.name = "RequestError";
  }
}

export interface RequestJsonOptions {
  url: string;
  method?: "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE";
  headers?: Record<string, string>;
  body?: unknown;
  /** Sends application/x-www-form-urlencoded (OAuth token endpoints). Not together with body. */
  form?: Record<string, string>;
  /** Exact hostnames the credentials may be sent to. Required. */
  allowedHosts: readonly string[];
  /** "text" returns the body as a string (OpenAPI documents may be YAML). Default "json". */
  responseType?: "json" | "text";
  /** Used to scrub every message. Pass one that knows the connection's secrets. */
  redact?: Redactor;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  /** Permit http:// for loopback hosts only (fake test servers). Never for real hosts. */
  allowLoopbackHttp?: boolean;
  /** Injected in tests. */
  fetchImpl?: typeof undiciFetch;
}

export interface RequestJsonResult<T = unknown> {
  status: number;
  /** Only a small safe subset of response headers. */
  headers: Record<string, string>;
  data: T;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
/** Response headers that are safe and useful (rate limit data for quirks). */
const SAFE_HEADER = /^(content-type|retry-after|x-[a-z0-9-]*usage[a-z0-9-]*|x-ratelimit-[a-z0-9-]+|ratelimit-[a-z0-9-]+|link)$/i;
const ERROR_SNIPPET_CHARS = 300;

export async function requestJson<T = unknown>(opts: RequestJsonOptions): Promise<RequestJsonResult<T>> {
  const redact = opts.redact ?? createRedactor();
  const doFetch = opts.fetchImpl ?? undiciFetch;
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const maxBytes = opts.maxBytes ?? 2 * 1024 * 1024;
  const maxRedirects = opts.maxRedirects ?? 3;
  const allowed = new Set(opts.allowedHosts.map((h) => h.toLowerCase()));
  if (allowed.size === 0) throw new RequestError("host_not_allowed", "no allowed hosts were given");

  const fail = (code: RequestErrorCode, message: string, status?: number, retryAfterMs?: number, errHeaders?: Record<string, string>): never => {
    throw new RequestError(code, redact(message), status, retryAfterMs, errHeaders);
  };

  const checkUrl = (raw: string): URL => {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return fail("invalid_url", "the request URL is not valid");
    }
    if (url.username || url.password) fail("invalid_url", "URLs with credentials are not allowed");
    const host = url.hostname.toLowerCase();
    if (!allowed.has(host)) fail("host_not_allowed", `host "${host}" is not allowed for this connection`);
    if (url.protocol !== "https:") {
      const loopbackOk = opts.allowLoopbackHttp === true && url.protocol === "http:" && LOOPBACK.has(host);
      if (!loopbackOk) fail("insecure_scheme", "only https is allowed");
    }
    return url;
  };

  let url = checkUrl(opts.url);
  let method = opts.method ?? "GET";
  const headers: Record<string, string> = { accept: "application/json", ...opts.headers };
  let body: string | undefined;
  const hasContentType = () => Object.keys(headers).some((h) => h.toLowerCase() === "content-type");
  if (opts.form !== undefined && opts.body !== undefined) fail("invalid_url", "give either a JSON body or a form, not both");
  if (opts.body !== undefined) {
    body = JSON.stringify(opts.body);
    if (!hasContentType()) headers["content-type"] = "application/json";
  } else if (opts.form !== undefined) {
    body = new URLSearchParams(opts.form).toString();
    if (!hasContentType()) headers["content-type"] = "application/x-www-form-urlencoded";
  }

  for (let hop = 0; ; hop++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await doFetch(url, { method, headers, body, redirect: "manual", signal: controller.signal });
    } catch (err) {
      clearTimeout(timer);
      if (controller.signal.aborted) return fail("timeout", `request timed out after ${timeoutMs} ms`);
      // Never forward err.message verbatim: it can embed URLs. Keep only the error code, if any.
      const code = (err as { cause?: { code?: string } }).cause?.code ?? (err as { code?: string }).code;
      return fail("network", `network error${code ? ` (${String(code)})` : ""}`);
    }

    // Redirect handling: only same-allowed-host redirects are followed.
    if (response.status >= 300 && response.status < 400 && response.headers.has("location")) {
      clearTimeout(timer);
      await response.body?.cancel().catch(() => undefined);
      if (hop >= maxRedirects) return fail("redirect_blocked", "too many redirects");
      let next: URL;
      try {
        next = new URL(response.headers.get("location")!, url);
      } catch {
        return fail("redirect_blocked", "the server sent an invalid redirect");
      }
      const nextHost = next.hostname.toLowerCase();
      if (!allowed.has(nextHost) || (next.protocol !== "https:" && !(opts.allowLoopbackHttp && LOOPBACK.has(nextHost)))) {
        return fail("redirect_blocked", `redirect to "${nextHost}" blocked; the credentials were not sent there`);
      }
      url = checkUrl(next.toString());
      if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === "POST")) {
        method = "GET";
        body = undefined;
      }
      continue;
    }

    try {
      const text = await readCapped(response, maxBytes, () => fail("too_large", `response is larger than ${maxBytes} bytes`));
      clearTimeout(timer);
      const safeHeaders: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        // A Link header is only parsed by the gateway (query names and values are checked there); pattern
        // redaction would eat the rel="next" part after a keyed parameter such as access_token=...
        if (SAFE_HEADER.test(key)) safeHeaders[key.toLowerCase()] = key.toLowerCase() === "link" ? value : redact(value);
      });
      if (!response.ok) {
        const snippet = redact(text).replace(/\s+/g, " ").slice(0, ERROR_SNIPPET_CHARS);
        const ra = Number(response.headers.get("retry-after"));
        const retryAfterMs = Number.isFinite(ra) && ra >= 0 ? Math.round(ra * 1000) : undefined;
        return fail("http_error", `HTTP ${response.status}${snippet ? `: ${snippet}` : ""}`, response.status, retryAfterMs, safeHeaders);
      }
      if (opts.responseType === "text") return { status: response.status, headers: safeHeaders, data: text as T };
      if (method === "HEAD" || text.length === 0) {
        return { status: response.status, headers: safeHeaders, data: undefined as T };
      }
      try {
        return { status: response.status, headers: safeHeaders, data: JSON.parse(text) as T };
      } catch {
        return fail("invalid_json", "the response was not valid JSON");
      }
    } catch (err) {
      clearTimeout(timer);
      if (err instanceof RequestError) throw err;
      if (controller.signal.aborted) return fail("timeout", `request timed out after ${timeoutMs} ms`);
      return fail("network", "network error while reading the response");
    }
  }
}

async function readCapped(response: Response | Awaited<ReturnType<typeof undiciFetch>>, maxBytes: number, tooLarge: () => never): Promise<string> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) tooLarge();
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      tooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}
