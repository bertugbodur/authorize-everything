import { applyAuth } from "../auth/adapters.js";
import { ensureFresh, ReauthRequiredError } from "../auth/refresh.js";
import { createRedactor } from "../policy/redact.js";
import { RateLimitedError, type RateLimiter } from "../policy/rate-limit.js";
import { requestJson, RequestError, type RequestJsonOptions } from "../policy/request.js";
import type { Catalog } from "../recipes/catalog.js";
import { buildOperationRequest, isValidPathValue, pathPlaceholders, RequestBuildError } from "../recipes/request-builder.js";
import type { Recipe } from "../recipes/schema.js";
import { VaultError } from "../vault/names.js";
import type { ConnectionRecord } from "../vault/store.js";
import type { Vault } from "../vault/vault.js";
import {
  apiCursor,
  CursorError,
  DEFAULT_MAX_CHARS,
  fitEntry,
  fitObject,
  findItems,
  parseCursor,
  projectFields,
  ResponseCache,
  UNTRUSTED_NOTICE,
  wrapUntrusted,
  type ApiCursorState,
  type Envelope,
} from "./response.js";

type Operation = Recipe["operations"][number];
type Primitive = string | number | boolean;

/** A failure with a message that is safe and useful to show Claude and the user. */
export class CallError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CallError";
  }
}

export interface CallDeps {
  vault: Vault;
  catalog: Catalog;
  cache: ResponseCache;
  fetchImpl?: RequestJsonOptions["fetchImpl"];
  sleep?: (ms: number) => Promise<void>;
  maxChars?: number;
  /** Only for local test recipes that have no local_port. */
  localPort?: number;
  now?: () => Date;
  /** Extra tries after a 429/5xx (default 3). */
  maxRetries?: number;
  /** Slows down and stops before a provider blocks the account. */
  limiter?: RateLimiter;
}

export interface ReadInput {
  app: string;
  profile?: string;
  operation_id: string;
  params?: Record<string, unknown>;
  fields?: string[];
  page_cursor?: string;
}

export interface WriteInput {
  app: string;
  profile?: string;
  operation_id: string;
  params?: Record<string, unknown>;
  /** JSON body for operations that take one. */
  body?: Record<string, unknown>;
  /** One sentence, shown to the user in the approval prompt, saying what will change. */
  confirm_summary: string;
}

const MAX_BODY_CHARS = 20_000;

const NAME_RE = /^[A-Za-z0-9_.\[\]-]{1,64}$/;
const FIELD_RE = /^[A-Za-z0-9_.-]{1,64}$/;
/** Credentials must never be passed as call parameters; they come from the vault only. */
const FORBIDDEN_PARAMS = new Set(["access_token", "refresh_token", "client_secret", "client_id", "authorization", "password", "api_key", "apikey", "appsecret_proof"]);
const MAX_RETRY_DELAY_MS = 30_000;

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function primitive(name: string, v: unknown): Primitive {
  if (typeof v === "string") {
    if (v.length > 500) throw new CallError(`parameter "${name}" is too long`);
    return v;
  }
  if (typeof v === "number" || typeof v === "boolean") return v;
  throw new CallError(`parameter "${name}" must be text, a number or true/false (or a list of those)`);
}

/** Splits `params` into path parameters and query parameters and checks them against the operation. */
export function splitParams(
  op: Operation,
  params: Record<string, unknown>,
): { pathParams: Record<string, string>; query: Record<string, string> } {
  const placeholders = new Set(pathPlaceholders(op.path));
  const pathParams: Record<string, string> = {};
  const query: Record<string, string> = {};
  const declared = op.parameters ? new Map(op.parameters.map((p) => [`${p.in}:${p.name}`, p])) : null;

  for (const [name, raw] of Object.entries(params)) {
    if (placeholders.has(name)) {
      const v = String(primitive(name, raw));
      if (!isValidPathValue(v)) throw new CallError(`parameter "${name}" has an invalid value`);
      pathParams[name] = v;
      continue;
    }
    if (!NAME_RE.test(name)) throw new CallError(`parameter name "${name.slice(0, 40)}" is not allowed`);
    if (FORBIDDEN_PARAMS.has(name.toLowerCase())) throw new CallError(`parameter "${name}" is not allowed: credentials are added automatically and cannot be passed`);
    const spec = declared?.get(`query:${name}`);
    if (declared && !spec && !(op.params && name in op.params)) {
      const allowed = op.parameters!.filter((p) => p.in === "query").map((p) => p.name);
      throw new CallError(`unknown parameter "${name}" for ${op.id}. Allowed: ${[...placeholders, ...allowed].join(", ") || "(none)"}`);
    }
    let value: string;
    if (Array.isArray(raw)) {
      if (raw.length > 50) throw new CallError(`parameter "${name}" has too many values`);
      value = raw.map((x) => String(primitive(name, x))).join(",");
    } else value = String(primitive(name, raw));
    if (spec?.enum && !spec.enum.includes(value)) throw new CallError(`parameter "${name}" must be one of: ${spec.enum.join(", ")}`);
    query[name] = value;
  }
  for (const ph of placeholders) if (!(ph in pathParams)) throw new CallError(`missing required parameter "${ph}"`);
  for (const p of op.parameters ?? []) {
    if (p.in === "query" && p.required && !(p.name in query)) throw new CallError(`missing required parameter "${p.name}"`);
  }
  return { pathParams, query };
}

/** Keys that hold credentials. Their values never reach Claude (e.g. Meta returns Page tokens in /me/accounts). */
const SECRET_KEYS = /^(access_token|refresh_token|id_token|client_secret|app_secret|appsecret_proof|token|secret|password|api_key|apikey)$/i;

function redactDeep(v: unknown, redact: (s: string) => string, depth = 0): unknown {
  if (typeof v === "string") return redact(v);
  if (depth > 40 || typeof v !== "object" || v === null) return v;
  if (Array.isArray(v)) return v.map((x) => redactDeep(x, redact, depth + 1));
  return Object.fromEntries(
    Object.entries(v).map(([k, x]) => [k, SECRET_KEYS.test(k) && x !== null && x !== undefined ? "[REDACTED]" : redactDeep(x, redact, depth + 1)]),
  );
}

function getPath(data: unknown, path: string | undefined): unknown {
  if (!path) return undefined;
  let cur = data;
  for (const k of path.split(".")) {
    if (typeof cur !== "object" || cur === null) return undefined;
    cur = (cur as Record<string, unknown>)[k];
  }
  return cur;
}

const NEXT_GUESSES = ["next_cursor", "nextCursor", "next_page_token", "nextPageToken", "next_token", "nextToken", "paging.cursors.after", "next"];

/** Looks at one response and builds the cursor for the API's next page, or null at the end. */
function nextApiCursor(args: {
  recipe: Recipe;
  op: Operation;
  data: unknown;
  headers: Record<string, string>;
  itemCount: number;
  query: Record<string, string>;
  pathParams: Record<string, string>;
  fields?: string[];
  allowedHosts: readonly string[];
  redact: (s: string) => string;
}): string | null {
  const { op, data, headers, query } = args;
  const state = (q: Record<string, string>): ApiCursorState => ({
    app: args.recipe.id,
    op: op.id,
    pp: args.pathParams,
    q,
    f: args.fields,
  });

  // A Link: <...>; rel="next" header works for any API. Only the query is taken over, never the URL.
  const link = headers.link && /<([^>]+)>\s*;\s*rel="?next"?/i.exec(headers.link);
  if (link) {
    try {
      const u = new URL(link[1]!, "https://placeholder.invalid");
      const q: Record<string, string> = {};
      for (const [k, v] of u.searchParams) {
        // Anything that looks like a credential is dropped: the cursor is shown to Claude.
        if (NAME_RE.test(k) && !FORBIDDEN_PARAMS.has(k.toLowerCase()) && v.length <= 500 && args.redact(v) === v) q[k] = v;
      }
      if (Object.keys(q).length > 0 && Object.keys(q).length <= 30) return apiCursor(state(q));
    } catch {
      /* ignore an unusable Link header */
    }
  }

  const p = op.pagination;
  if (!p || p.type === "link_header") return null;
  if (p.type === "cursor") {
    if (p.more && !getPath(data, p.more)) return null;
    const candidates = p.next ? [p.next] : NEXT_GUESSES;
    for (const path of candidates) {
      const v = getPath(data, path);
      if ((typeof v === "string" && v.length > 0 && v.length <= 500) || typeof v === "number") {
        return apiCursor(state({ ...query, [p.param ?? "cursor"]: String(v) }));
      }
    }
    return null;
  }
  // offset
  const param = p.param ?? "offset";
  const limit = Number(p.limit_param ? query[p.limit_param] : NaN);
  if (args.itemCount === 0 || (Number.isFinite(limit) && args.itemCount < limit)) return null;
  const offset = Number(query[param] ?? 0);
  return apiCursor(state({ ...query, [param]: String((Number.isFinite(offset) ? offset : 0) + args.itemCount) }));
}

function secretsFor(rec: ConnectionRecord, vault: Vault): Promise<Record<string, string>> {
  return Promise.all(
    Object.keys(rec.fields).map(async (f) => [f, await vault.getSecret(rec.app, rec.profile, f)] as const),
  ).then((pairs) => Object.fromEntries(pairs.filter((p): p is [string, string] => p[1] !== null)));
}

export const runRead = (deps: CallDeps, input: ReadInput): Promise<Envelope> => execute(deps, input, "read");

/**
 * Runs an operation that CHANGES data (handoff §5.5). Extra rules compared with a read:
 * the operation must be marked write, the connection must have write access switched on, and
 * the permissions it needs must have been granted. It is never retried (a repeated write could
 * happen twice) and it never pages. The user's approval comes from the PreToolUse hook.
 */
export const runWrite = (deps: CallDeps, input: WriteInput): Promise<Envelope> => execute(deps, input, "write");

/** Credential-like keys anywhere in a request body are refused, as they are in parameters. */
function checkBody(body: unknown, depth = 0): void {
  if (depth > 12) throw new CallError("the request body is nested too deeply");
  if (Array.isArray(body)) return body.forEach((x) => checkBody(x, depth + 1));
  if (typeof body !== "object" || body === null) return;
  for (const [k, v] of Object.entries(body)) {
    if (FORBIDDEN_PARAMS.has(k.toLowerCase())) throw new CallError(`the body field "${k}" is not allowed: credentials are added automatically and cannot be passed`);
    checkBody(v, depth + 1);
  }
}

async function execute(deps: CallDeps, input: ReadInput | WriteInput, mode: "read" | "write"): Promise<Envelope> {
  const { vault } = deps;
  const readInput = input as ReadInput;
  const writeInput = input as WriteInput;
  let recipe: Recipe;
  try {
    recipe = await deps.catalog.get(input.app);
  } catch (err) {
    if (err instanceof VaultError) throw new CallError(`There is no recipe for "${input.app}". Use ae_list_connections to see connected apps.`);
    throw err;
  }
  const op = recipe.operations.find((o) => o.id === input.operation_id);
  if (!op) throw new CallError(`"${recipe.id}" has no operation "${input.operation_id}". Use ae_search_operations to find one.`);
  if (mode === "read" && op.write === true) throw new CallError(`"${op.id}" changes data, so it cannot run through ae_call. Writes use ae_call_write and need the user's approval.`);
  if (mode === "write") {
    if (op.write !== true) throw new CallError(`"${op.id}" only reads data. Use ae_call for it.`);
    if (typeof writeInput.confirm_summary !== "string" || writeInput.confirm_summary.trim().length === 0) throw new CallError("confirm_summary is required: say in one sentence what will change.");
    if (writeInput.body !== undefined) {
      if (typeof writeInput.body !== "object" || writeInput.body === null || Array.isArray(writeInput.body)) throw new CallError("body must be a JSON object");
      if (JSON.stringify(writeInput.body).length > MAX_BODY_CHARS) throw new CallError("the request body is too large");
      checkBody(writeInput.body);
    }
  }

  let profile: string;
  try {
    profile = await vault.resolveProfile(recipe.id, input.profile);
  } catch (err) {
    if (err instanceof VaultError) throw new CallError(`${err.message}. Connect it with: ae connect ${recipe.id}`);
    throw err;
  }
  const owner = `${recipe.id}:${profile}:${op.id}`;
  const maxChars = deps.maxChars ?? DEFAULT_MAX_CHARS;

  // ---- cursor
  let params = { ...(input.params ?? {}) };
  let fields = mode === "read" ? readInput.fields : undefined;
  if (mode === "read" && readInput.page_cursor) {
    let cur;
    try {
      cur = parseCursor(readInput.page_cursor!);
    } catch (err) {
      throw new CallError(err instanceof CursorError ? err.message : "invalid page cursor");
    }
    if (cur.kind === "mem") {
      const entry = deps.cache.get(cur.id);
      if (!entry) throw new CallError("This page cursor has expired. Repeat the original call.");
      if (entry.owner !== owner) throw new CallError("This page cursor belongs to a different call.");
      return fitEntry(entry, cur.id, cur.offset, entry.base, maxChars).envelope;
    }
    if (cur.app !== recipe.id || cur.op !== op.id) throw new CallError("This page cursor belongs to a different call.");
    params = { ...params, ...cur.pp, ...cur.q };
    fields = cur.f ?? fields;
  }

  const rec = await vault.get(recipe.id, profile);
  if (!rec) throw new CallError(`"${recipe.id}" is not connected.`);
  const method = recipe.auth.methods.find((m) => m.id === rec.auth_method);
  if (!method) throw new CallError("The connection's sign-in method is no longer in the recipe. Reconnect.");
  if (mode === "write") {
    if (!rec.write_enabled) {
      throw new CallError(`Write access is off for ${recipe.id}:${profile}. Nothing was changed. To allow it, the user reconnects with: ae connect ${recipe.id} --profile ${profile} and ticks a write permission.`);
    }
    const missing = (op.scopes ?? []).filter((s) => !rec.scopes.includes(s));
    if (missing.length) throw new CallError(`"${op.id}" needs the permission(s) ${missing.join(", ")}, which were not granted to this connection. Nothing was changed.`);
  }

  // ---- host lock: the token only goes to hosts the user confirmed when connecting
  const allowedHosts = recipe.hosts.filter((h) => rec.hosts.includes(h));
  if (!rec.hosts.includes(recipe.hosts[0]!)) {
    throw new CallError(`The hosts in the "${recipe.id}" recipe changed since you connected, so the key will not be sent. Reconnect with: ae connect ${recipe.id}`);
  }

  // ---- expiry and renewal
  const status = await vault.status(rec);
  if (status.missingFields.length) throw new CallError(`The saved key for ${recipe.id} is missing from the keychain. Reconnect with: ae connect ${recipe.id} --profile ${profile}`);
  if (!status.renewable && status.expired) {
    throw new CallError(`The ${recipe.id} connection (${profile}) has expired. Reconnect with: ae connect ${recipe.id} --profile ${profile}`);
  }
  if (status.renewable) {
    try {
      await ensureFresh({ recipe, vault, app: recipe.id, profile, fetchImpl: deps.fetchImpl, localPort: deps.localPort, now: deps.now });
    } catch (err) {
      if (err instanceof ReauthRequiredError) throw new CallError(err.message);
      throw new CallError(`Could not renew the ${recipe.id} sign-in: ${(err as Error).message}`);
    }
  }

  // ---- build the request
  const { pathParams, query } = splitParams(op, params);
  if (fields) for (const f of fields) if (!FIELD_RE.test(f)) throw new CallError(`field name "${f.slice(0, 40)}" is not allowed`);
  if (fields?.length && op.fields_param && !(op.fields_param in query)) {
    query[op.fields_param] = [...new Set(fields.map((f) => f.split(".")[0]!))].join(",");
  }
  let built;
  try {
    built = buildOperationRequest(recipe, op, { pathParams, query, localPort: deps.localPort });
  } catch (err) {
    if (err instanceof RequestBuildError) throw new CallError(err.message);
    throw err;
  }
  const effectiveQuery = Object.fromEntries(new URL(built.url).searchParams);

  const secrets = await secretsFor(rec, vault);
  const redact = createRedactor(Object.values(secrets));
  if (method.type === "basic" && secrets.key_id && secrets.key_secret) redact.add(`${secrets.key_id}:${secrets.key_secret}`);
  let auth;
  try {
    auth = applyAuth(method, secrets);
  } catch (err) {
    throw new CallError(redact((err as Error).message));
  }
  const url = new URL(built.url);
  for (const [k, v] of Object.entries(auth.query)) url.searchParams.set(k, v);

  // ---- send, retrying only temporary failures (429, 5xx) of read requests
  const sleep = deps.sleep ?? defaultSleep;
  // A write is never repeated automatically: the first try may have worked even if the answer was lost.
  const maxRetries = mode === "write" ? 0 : (deps.maxRetries ?? 3);
  let res;
  const limitKey = `${recipe.id}:${profile}`;
  const limitQuirk = recipe.rate_limit?.quirk;
  for (let attempt = 0; ; attempt++) {
    try {
      await deps.limiter?.beforeCall(limitKey, recipe.name);
    } catch (err) {
      if (err instanceof RateLimitedError) throw new CallError(err.message);
      throw err;
    }
    try {
      res = await requestJson({
        url: url.toString(),
        method: built.method,
        ...(mode === "write" && writeInput.body !== undefined ? { body: writeInput.body } : {}),
        headers: auth.headers,
        allowedHosts,
        allowLoopbackHttp: recipe.type === "local",
        redact,
        fetchImpl: deps.fetchImpl,
      });
      deps.limiter?.record(limitKey, limitQuirk, res.headers);
      break;
    } catch (err) {
      if (!(err instanceof RequestError)) throw new CallError(redact((err as Error).message));
      deps.limiter?.record(limitKey, limitQuirk, err.headers);
      if (err.code === "http_error") deps.limiter?.recordError(limitKey, limitQuirk, err.message);
      const temporary = err.code === "http_error" && (err.status === 429 || (err.status ?? 0) >= 500);
      if (temporary && attempt < maxRetries) {
        await sleep(Math.min(err.retryAfterMs ?? 500 * 2 ** attempt, MAX_RETRY_DELAY_MS));
        continue;
      }
      if (err.code === "http_error" && (err.status === 401 || err.status === 403)) {
        throw new CallError(`The provider refused the key (${err.message}). It may have expired or been revoked: reconnect with ae connect ${recipe.id} --profile ${profile}`);
      }
      if (err.status === 429) deps.limiter?.blockFor(limitKey, err.retryAfterMs ?? 60_000);
      // After a lost answer, a server error or a timeout the change may still have happened.
      const uncertain = mode === "write" && (err.code !== "http_error" || (err.status ?? 0) >= 500);
      const tail = uncertain ? " The change may or may not have been applied: check before trying again." : "";
      throw new CallError((temporary && mode === "read" ? `${err.message} (gave up after ${attempt + 1} tries)` : err.message) + tail);
    }
  }

  // ---- shape the answer
  // The API may reflect the key (or something shaped like one) in its answer: redact every string.
  let data: unknown = redactDeep(res.data, redact);
  if (fields?.length && data !== undefined) data = projectFields(data, fields);
  const names = new Set((recipe.untrusted_fields ?? []).map((n) => n.toLowerCase()));
  let wrapped = 0;
  if (names.size && data !== undefined) {
    const w = wrapUntrusted(data, names);
    data = w.value;
    wrapped = w.wrapped;
  }

  const loc = findItems(data);
  const apiNext = mode === "write" ? null : nextApiCursor({
    recipe,
    op,
    data: redactDeep(res.data, redact),
    headers: res.headers,
    itemCount: loc?.items.length ?? 0,
    query: effectiveQuery,
    pathParams,
    fields,
    allowedHosts,
    redact,
  });

  const base: Envelope = {
    ok: true,
    app: recipe.id,
    profile,
    operation_id: op.id,
    status: res.status,
    ...(mode === "write" ? { write: true, changed: writeInput.confirm_summary.trim().slice(0, 300) } : {}),
    ...(wrapped > 0 ? { notice: UNTRUSTED_NOTICE } : {}),
  };

  let envelope: Envelope;
  const whole: Envelope = { ...base, truncated: false, next_cursor: apiNext, data };
  if (data === undefined || JSON.stringify(whole).length <= maxChars) {
    envelope = whole;
  } else if (loc) {
    const entry = { owner, base, data, path: loc.path, items: loc.items, apiNext };
    const id = deps.cache.put(entry);
    envelope = fitEntry({ ...entry, at: 0 }, id, 0, base, maxChars).envelope;
  } else {
    envelope = fitObject(data, base, maxChars, apiNext).envelope;
  }

  await vault.recordUse(recipe.id, profile, op.id).catch(() => undefined);
  return envelope;
}
