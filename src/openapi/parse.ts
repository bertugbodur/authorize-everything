import { parse } from "yaml";

/**
 * Minimal OpenAPI 3.x reader (handoff §2, §8 problem 15). It extracts only what a recipe needs:
 * servers, security schemes, and per-operation id, summary, parameters and required scopes.
 * Internal $refs are resolved; external ones are not followed. Nothing in the document is executed.
 */

export class OpenApiError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OpenApiError";
  }
}

export const MAX_SPEC_BYTES = 8 * 1024 * 1024;
const MAX_OPERATIONS = 1000;
const METHODS = ["get", "head", "post", "put", "patch", "delete"] as const;

export interface SpecParameter {
  name: string;
  in: "path" | "query";
  required: boolean;
  description?: string;
  type?: string;
  enum?: string[];
  default?: string | number | boolean;
}

export interface SpecOperation {
  operationId?: string;
  method: Uppercase<(typeof METHODS)[number]>;
  path: string;
  summary?: string;
  parameters: SpecParameter[];
  scopes: string[];
}

export type SpecSecurityScheme =
  | { key: string; type: "apiKey"; in: "header" | "query" | "cookie"; name: string }
  | { key: string; type: "http"; scheme: string }
  | { key: string; type: "oauth2"; authorizationUrl: string; tokenUrl: string; scopes: Record<string, string> }
  | { key: string; type: "unsupported"; reason: string };

export interface ParsedSpec {
  title: string;
  externalDocsUrl?: string;
  /** Absolute https/http server URLs, variables filled with their defaults. */
  servers: string[];
  operations: SpecOperation[];
  securitySchemes: SpecSecurityScheme[];
  notes: string[];
}

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);

function oneLine(text: string | undefined, max: number): string | undefined {
  const t = text?.replace(/\s+/g, " ").trim();
  return t ? t.slice(0, max) : undefined;
}

export function parseOpenApi(text: string, docUrl?: string): ParsedSpec {
  if (Buffer.byteLength(text, "utf8") > MAX_SPEC_BYTES) throw new OpenApiError("the API description is larger than 8 MB");
  let doc: unknown;
  try {
    doc = parse(text, { maxAliasCount: 200, uniqueKeys: false });
  } catch (err) {
    throw new OpenApiError(`the API description is not valid JSON or YAML: ${(err as Error).message.split("\n")[0]}`);
  }
  if (!isObj(doc)) throw new OpenApiError("the API description is not an object");
  if (typeof doc.swagger === "string") throw new OpenApiError("this is a Swagger 2.0 document; only OpenAPI 3.x is supported (convert it first)");
  if (typeof doc.openapi !== "string" || !doc.openapi.startsWith("3.")) throw new OpenApiError("not an OpenAPI 3.x document (missing \"openapi: 3.x\")");

  const notes: string[] = [];

  const resolve = (node: unknown, depth = 0): unknown => {
    if (!isObj(node) || typeof node.$ref !== "string") return node;
    if (depth > 10) throw new OpenApiError("$ref chain is too deep");
    const ref = node.$ref;
    if (!ref.startsWith("#/")) throw new OpenApiError(`external $ref is not supported: ${ref.slice(0, 80)}`);
    let cur: unknown = doc;
    for (const raw of ref.slice(2).split("/")) {
      const key = decodeURIComponent(raw).replace(/~1/g, "/").replace(/~0/g, "~");
      if (!isObj(cur) || !(key in cur)) throw new OpenApiError(`broken $ref: ${ref.slice(0, 80)}`);
      cur = cur[key];
    }
    return resolve(cur, depth + 1);
  };

  const info = isObj(doc.info) ? doc.info : {};
  const title = oneLine(str(info.title), 80) ?? "api";
  const ext = isObj(doc.externalDocs) ? str(doc.externalDocs.url) : undefined;

  // ---- servers
  const servers: string[] = [];
  const rawServers = Array.isArray(doc.servers) && doc.servers.length ? doc.servers : [{ url: "/" }];
  for (const s of rawServers) {
    if (!isObj(s) || typeof s.url !== "string") continue;
    const vars = isObj(s.variables) ? s.variables : {};
    const filled = s.url.replace(/\{([^}]+)\}/g, (_m, name: string) => {
      const v = vars[name];
      return isObj(v) && typeof v.default === "string" ? v.default : `{${name}}`;
    });
    try {
      const u = new URL(filled, docUrl);
      if (u.username || u.password) {
        notes.push("a server URL with credentials was ignored");
        continue;
      }
      if (u.protocol !== "https:" && u.protocol !== "http:") continue;
      servers.push(`${u.origin}${u.pathname.replace(/\/+$/, "")}`);
    } catch {
      notes.push(`a server URL could not be used: ${filled.slice(0, 80)}`);
    }
  }

  // ---- security schemes
  const securitySchemes: SpecSecurityScheme[] = [];
  const schemes = isObj(doc.components) && isObj(doc.components.securitySchemes) ? doc.components.securitySchemes : {};
  for (const [key, raw] of Object.entries(schemes)) {
    let sc: unknown;
    try {
      sc = resolve(raw);
    } catch {
      securitySchemes.push({ key, type: "unsupported", reason: "unreadable" });
      continue;
    }
    if (!isObj(sc)) continue;
    if (sc.type === "apiKey" && typeof sc.name === "string" && (sc.in === "header" || sc.in === "query" || sc.in === "cookie")) {
      securitySchemes.push({ key, type: "apiKey", in: sc.in, name: sc.name });
    } else if (sc.type === "http" && typeof sc.scheme === "string") {
      securitySchemes.push({ key, type: "http", scheme: sc.scheme.toLowerCase() });
    } else if (sc.type === "oauth2" && isObj(sc.flows) && isObj(sc.flows.authorizationCode)) {
      const f = sc.flows.authorizationCode;
      const scopes: Record<string, string> = {};
      if (isObj(f.scopes)) for (const [n, d] of Object.entries(f.scopes)) scopes[n] = oneLine(typeof d === "string" ? d : "", 200) ?? n;
      if (typeof f.authorizationUrl === "string" && typeof f.tokenUrl === "string") {
        securitySchemes.push({ key, type: "oauth2", authorizationUrl: f.authorizationUrl, tokenUrl: f.tokenUrl, scopes });
      } else securitySchemes.push({ key, type: "unsupported", reason: "oauth2 without URLs" });
    } else {
      securitySchemes.push({ key, type: "unsupported", reason: String(sc.type ?? "unknown") });
    }
  }

  // ---- operations
  const operations: SpecOperation[] = [];
  const paths = isObj(doc.paths) ? doc.paths : {};
  const globalSecurity = Array.isArray(doc.security) ? doc.security : [];
  const oauthKeys = new Set(securitySchemes.filter((s) => s.type === "oauth2").map((s) => s.key));

  const scopesOf = (security: unknown): string[] => {
    const out = new Set<string>();
    if (Array.isArray(security)) {
      for (const req of security) {
        if (!isObj(req)) continue;
        for (const [k, list] of Object.entries(req)) if (oauthKeys.has(k) && Array.isArray(list)) for (const s of list) if (typeof s === "string") out.add(s);
      }
    }
    return [...out];
  };

  const readParams = (list: unknown): SpecParameter[] => {
    const out: SpecParameter[] = [];
    if (!Array.isArray(list)) return out;
    for (const item of list) {
      let p: unknown;
      try {
        p = resolve(item);
      } catch {
        continue;
      }
      if (!isObj(p) || typeof p.name !== "string" || (p.in !== "path" && p.in !== "query")) continue;
      let schema: Json = {};
      try {
        const r = resolve(p.schema);
        if (isObj(r)) schema = r;
      } catch {
        /* ignore an unreadable schema */
      }
      const prim = (v: unknown) => (typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? v : undefined);
      out.push({
        name: p.name,
        in: p.in,
        required: p.in === "path" ? true : p.required === true,
        description: oneLine(str(p.description), 300),
        type: str(schema.type),
        enum: Array.isArray(schema.enum) ? schema.enum.filter((e) => typeof e === "string" || typeof e === "number").map(String).slice(0, 30) : undefined,
        default: prim(schema.default),
      });
    }
    return out;
  };

  let skippedRefs = 0;
  for (const [path, rawItem] of Object.entries(paths)) {
    if (!path.startsWith("/")) continue;
    if (isObj(rawItem) && typeof rawItem.$ref === "string") {
      skippedRefs++;
      continue;
    }
    if (!isObj(rawItem)) continue;
    const shared = readParams(rawItem.parameters);
    for (const m of METHODS) {
      const op = rawItem[m];
      if (!isObj(op)) continue;
      if (operations.length >= MAX_OPERATIONS) {
        notes.push(`only the first ${MAX_OPERATIONS} operations were kept`);
        break;
      }
      const own = readParams(op.parameters);
      const merged = [...shared.filter((s) => !own.some((o) => o.name === s.name && o.in === s.in)), ...own];
      operations.push({
        operationId: str(op.operationId),
        method: m.toUpperCase() as SpecOperation["method"],
        path,
        summary: oneLine(str(op.summary) ?? str(op.description), 200),
        parameters: merged,
        scopes: scopesOf("security" in op ? op.security : globalSecurity),
      });
    }
  }
  if (skippedRefs) notes.push(`${skippedRefs} path(s) that use $ref were skipped`);

  return { title, externalDocsUrl: ext, servers: [...new Set(servers)], operations, securitySchemes, notes };
}
