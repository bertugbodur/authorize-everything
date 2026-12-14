import { stringify } from "yaml";
import { hostnameProblem, pathProblem, recipeSchema, urlProblem, type Recipe } from "../recipes/schema.js";
import { OpenApiError, type ParsedSpec, type SpecOperation, type SpecParameter } from "./parse.js";

/**
 * Builds a recipe from an OpenAPI document (the "generic" recipe, handoff §9.1).
 * Read operations are GET/HEAD; everything else is a write. The server URL is chosen and confirmed
 * by the user, never taken silently from the document. The result is validated by the same
 * strict schema as hand-written recipes.
 */

export interface GenerateOptions {
  /** The server URL the user confirmed (one of spec.servers, or typed by the user). */
  server: string;
  appId?: string;
  /** Test only: allow http://localhost:PORT and produce a `type: local` recipe. */
  allowLocal?: boolean;
  /** The URL the description was loaded from (used as the docs link when it is https). */
  docUrl?: string;
  today?: string;
}

export interface GeneratedRecipe {
  recipe: Recipe;
  yaml: string;
  notes: string[];
}

const UNTRUSTED_DEFAULTS = [
  "description", "body", "text", "message", "comment", "comments", "caption", "note", "notes",
  "content", "bio", "title", "subject", "summary", "display_name", "username",
];
const WRITE_WORDS = /write|delete|admin|manage|modify|update|create|edit|publish|post|send|full/i;
const PARAM_NAME_RE = /^[A-Za-z0-9_.\[\]-]{1,64}$/;
const CURSOR_PARAMS = ["cursor", "after", "page_token", "pageToken", "starting_after", "next_token", "nextToken"];
const NEXT_PATH_GUESS: Record<string, string> = {
  cursor: "next_cursor", after: "paging.cursors.after", page_token: "next_page_token", pageToken: "nextPageToken",
  starting_after: "next_starting_after", next_token: "next_token", nextToken: "nextToken",
};

const snake = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
function slug(s: string, max = 40): string {
  let out = snake(s).replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max).replace(/-+$/g, "");
  if (!/^[a-z]/.test(out)) out = `api-${out}`.replace(/-+$/g, "");
  return out || "api";
}
function opIdFor(op: SpecOperation): string {
  const base = op.operationId ? snake(op.operationId) : `${op.method.toLowerCase()}_${op.path}`;
  let id = base.replace(/[^a-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "").replace(/_+/g, "_");
  if (!/^[a-z]/.test(id)) id = `op_${id}`;
  return id.slice(0, 64).replace(/[_-]+$/g, "") || "op";
}

export function generateRecipe(spec: ParsedSpec, opts: GenerateOptions): GeneratedRecipe {
  const notes = [...spec.notes];

  // ---- server -> hosts, base_path, type
  let serverUrl: URL;
  try {
    serverUrl = new URL(opts.server);
  } catch {
    throw new OpenApiError("the server address is not a valid URL");
  }
  if (serverUrl.username || serverUrl.password) throw new OpenApiError("the server address must not contain credentials");
  const local = opts.allowLocal === true && serverUrl.hostname === "localhost" && serverUrl.protocol === "http:";
  if (!local && serverUrl.protocol !== "https:") throw new OpenApiError("the server address must use https");
  if (!local && serverUrl.port) throw new OpenApiError("servers with a port number are not supported (the key would go to the standard https port instead)");
  const hostProblem = hostnameProblem(serverUrl.hostname, local);
  if (hostProblem) throw new OpenApiError(`the server host is not acceptable: ${hostProblem}`);
  const basePath = serverUrl.pathname.replace(/\/+$/, "");
  if (basePath && pathProblem(basePath)) throw new OpenApiError(`the server path is not acceptable: ${pathProblem(basePath)}`);
  const hosts = [serverUrl.hostname];

  // ---- auth methods and scopes
  const methods: Record<string, unknown>[] = [];
  const scopeMap = new Map<string, { plain_en: string; write: boolean }>();
  const usedIds = new Set<string>();
  const methodId = (base: string) => {
    let id = slug(base, 30).replace(/-/g, "_");
    let n = 2;
    const root = id;
    while (usedIds.has(id)) id = `${root}_${n++}`;
    usedIds.add(id);
    return id;
  };

  for (const sc of spec.securitySchemes) {
    if (sc.type === "apiKey") {
      if (sc.in === "cookie" || !/^[A-Za-z0-9_-]{1,64}$/.test(sc.name)) {
        notes.push(`sign-in method "${sc.key}" was skipped (cookie or unusual key name)`);
        continue;
      }
      methods.push({ id: methodId(sc.key), type: "api_key", label: `API key (${sc.in}: ${sc.name})`, in: sc.in, name: sc.name });
    } else if (sc.type === "http" && sc.scheme === "bearer") {
      methods.push({ id: methodId(sc.key), type: "bearer", label: "Bearer token" });
    } else if (sc.type === "http" && sc.scheme === "basic") {
      methods.push({ id: methodId(sc.key), type: "basic", label: "API key ID and secret (HTTP Basic)" });
    } else if (sc.type === "oauth2" && !local) {
      if (urlProblem(sc.authorizationUrl, false) || urlProblem(sc.tokenUrl, false)) {
        notes.push(`OAuth method "${sc.key}" was skipped (its URLs are not usable)`);
        continue;
      }
      const tokenHost = new URL(sc.tokenUrl).hostname;
      if (!hosts.includes(tokenHost)) hosts.push(tokenHost);
      methods.push({
        id: methodId(sc.key),
        type: "oauth2_code",
        label: `Sign in through the provider (OAuth, ${sc.key})`,
        authorize_url: sc.authorizationUrl,
        token_url: sc.tokenUrl,
        client: "user_owned",
        redirect: "loopback",
        pkce: false,
      });
      for (const [name, desc] of Object.entries(sc.scopes)) {
        if (/^[A-Za-z0-9_.:-]{1,100}$/.test(name) && !scopeMap.has(name)) scopeMap.set(name, { plain_en: desc, write: WRITE_WORDS.test(name) });
      }
    } else {
      notes.push(`sign-in method "${sc.key}" (${sc.type === "unsupported" ? sc.reason : sc.type}) is not supported and was skipped`);
    }
  }
  if (methods.length === 0) {
    methods.push({ id: "bearer", type: "bearer", label: "Bearer token (the description names no usable sign-in method)" });
    notes.push("no usable sign-in method was found; a bearer token was assumed");
  }
  const scopes = [...scopeMap.entries()].slice(0, 200).map(([name, v]) => ({
    name,
    plain_en: v.plain_en,
    risk: v.write ? "high" : "low",
    ...(v.write ? { write: true } : {}),
  }));

  // ---- operations
  const ops: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  for (const op of spec.operations) {
    const placeholders = [...op.path.matchAll(/\{([^}]*)\}/g)].map((m) => m[1]!);
    if (pathProblem(op.path) || placeholders.some((p) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(p)) || op.path.includes("?")) {
      skipped++;
      continue;
    }
    let id = opIdFor(op);
    const root = id;
    for (let n = 2; seen.has(id); n++) id = `${root.slice(0, 60)}_${n}`;
    seen.add(id);

    const params: SpecParameter[] = op.parameters.filter((p) => PARAM_NAME_RE.test(p.name) && (p.in === "query" || placeholders.includes(p.name)));
    for (const ph of placeholders) if (!params.some((p) => p.in === "path" && p.name === ph)) params.push({ name: ph, in: "path", required: true, type: "string" });
    const byName = new Map<string, SpecParameter>();
    for (const p of params) byName.set(`${p.in}:${p.name}`, p);

    const queryNames = [...byName.values()].filter((p) => p.in === "query").map((p) => p.name);
    const cursorParam = CURSOR_PARAMS.find((c) => queryNames.includes(c));
    const pagination = cursorParam
      ? { type: "cursor", param: cursorParam, next: NEXT_PATH_GUESS[cursorParam] }
      : queryNames.includes("offset")
        ? { type: "offset", param: "offset", ...(queryNames.includes("limit") ? { limit_param: "limit" } : {}) }
        : undefined;
    const fieldsParam = ["fields", "select"].find((f) => queryNames.includes(f));
    const write = op.method !== "GET" && op.method !== "HEAD";

    ops.push({
      id,
      method: op.method,
      path: op.path,
      summary_en: op.summary ?? `${op.method} ${op.path}`.slice(0, 200),
      ...(write ? { write: true } : {}),
      parameters: [...byName.values()].slice(0, 60).map((p) => ({
        name: p.name,
        in: p.in,
        ...(p.required ? { required: true } : {}),
        ...(p.description ? { description: p.description } : {}),
        ...(p.type && ["string", "integer", "number", "boolean", "array", "object"].includes(p.type) ? { type: p.type } : {}),
        ...(p.enum?.length && p.enum.every((e) => e.length <= 100) ? { enum: p.enum } : {}),
        ...(p.default !== undefined && String(p.default).length <= 500 ? { default: p.default } : {}),
      })),
      ...(fieldsParam ? { fields_param: fieldsParam } : {}),
      ...(pagination ? { pagination } : {}),
      ...(op.scopes.filter((s) => scopeMap.has(s)).length ? { scopes: op.scopes.filter((s) => scopeMap.has(s)) } : {}),
    });
  }
  if (skipped) notes.push(`${skipped} operation(s) with unusual paths were skipped`);
  if (ops.length === 0) throw new OpenApiError("the description has no usable operations");

  const testOp = ops.find(
    (o) => o.method === "GET" && !(o.parameters as { required?: boolean }[]).some((p) => p.required),
  ) as { id: string } | undefined;
  if (!testOp) notes.push("no read operation without required parameters was found, so the connection cannot be tested");

  // ---- docs link
  const docsCandidates = [spec.externalDocsUrl, opts.docUrl, `https://${local ? "example.com" : hosts[0]}`];
  const docs = docsCandidates.find((u) => u && urlProblem(u, false) === null)!;

  const raw: Record<string, unknown> = {
    id: opts.appId ?? slug(spec.title),
    name: spec.title.slice(0, 80),
    ...(local ? { type: "local", local_port: Number(serverUrl.port) || 80 } : {}),
    checked_at: opts.today ?? new Date().toISOString().slice(0, 10),
    docs,
    hosts,
    ...(basePath ? { base_path: basePath } : {}),
    auth: { methods },
    ...(scopes.length ? { scopes, default_scopes: scopes.filter((s) => !("write" in s)).slice(0, 10).map((s) => s.name) } : {}),
    operations: ops,
    untrusted_fields: UNTRUSTED_DEFAULTS,
    ...(testOp ? { test_call: testOp.id } : {}),
  };

  const parsed = recipeSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.slice(0, 5).map((i) => `${i.path.join(".")}: ${i.message}`);
    throw new OpenApiError(`the generated recipe is not valid (${issues.join("; ")})`);
  }
  return { recipe: parsed.data, yaml: stringify(raw), notes };
}
