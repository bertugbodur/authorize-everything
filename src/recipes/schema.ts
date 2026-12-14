import { z } from "zod";
import { QUIRK_NAMES } from "../auth/quirks/names.js";

/**
 * Recipe schema (handoff §4). A recipe is DATA only: every object is strict,
 * so unknown keys (script, command, eval, js, ...) are rejected.
 */

const HOSTNAME_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const ALPHA_LABEL = /^[a-z][a-z0-9-]*$/;

/** Returns an error message for an unacceptable host, or null when it is fine. */
export function hostnameProblem(host: string, allowLocalhost: boolean): string | null {
  if (host !== host.toLowerCase()) return "host must be lowercase";
  if (host.includes("*")) return "wildcard hosts are not allowed";
  if (/[/:@?#\s\\]/.test(host)) return "host must be a bare hostname (no scheme, port, path or credentials)";
  if (host.startsWith(".") || host.endsWith(".")) return "host must not start or end with a dot";
  if (host === "localhost") {
    return allowLocalhost ? null : "localhost is only allowed in recipes with type: local";
  }
  const labels = host.split(".");
  if (labels.length < 2) return "host must be a fully qualified domain name";
  if (!labels.every((l) => HOSTNAME_LABEL.test(l))) return "host contains an invalid label";
  // The top-level label must start with a letter: this rejects every numeric IP form
  // (dotted, decimal, hex), because "127.0.0.1" and "2130706433" end in digits.
  if (!ALPHA_LABEL.test(labels[labels.length - 1]!)) return "IP addresses are not allowed";
  return null;
}

/** Operation paths are relative to the recipe hosts, so a token can never be sent elsewhere. */
export function pathProblem(path: string): string | null {
  if (!path.startsWith("/")) return "path must start with a single /";
  if (path.startsWith("//")) return "path must not start with // (protocol-relative URL)";
  if (/^[a-z][a-z0-9+.-]*:/i.test(path)) return "path must not be a full URL";
  if (path.includes("://")) return "path must not contain a URL";
  if (path.includes("\\")) return "path must not contain backslashes";
  if (/[\s\u0000-\u001f]/.test(path)) return "path must not contain whitespace or control characters";
  if (path.includes("?") || path.includes("#")) return "path must not contain a query or fragment (use params)";
  if (path.split("/").some((seg) => seg === ".." || seg === ".")) return "path must not contain dot segments";
  if (/%2e|%2f|%5c/i.test(path)) return "path must not contain encoded dots or slashes";
  return null;
}

/**
 * URLs are plain strings in the field schema and checked in the recipe-level refinement,
 * because what is allowed depends on the recipe type (only "local" test recipes may use localhost).
 * Placeholders: {api_version} and {local_port}.
 */
const urlString = z.string().max(2048);

export function urlProblem(value: string, allowLocalhost: boolean): string | null {
  let url: URL;
  try {
    url = new URL(value.replace(/\{local_port\}/g, "1234").replace(/\{[a-z_]+\}/g, "x"));
  } catch {
    return "must be a valid URL";
  }
  if (url.username || url.password) return "must not contain credentials";
  const isLocal = allowLocalhost && url.hostname === "localhost";
  if (url.protocol !== "https:" && !(isLocal && url.protocol === "http:")) return "must use https";
  return hostnameProblem(url.hostname, allowLocalhost);
}

const quirkName = z.enum(QUIRK_NAMES);
const nonEmpty = z.string().min(1).max(500);
const idString = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/, "must be lowercase letters, digits, - or _");

const authBase = {
  id: idString,
  label: nonEmpty,
  /** Small line above the method's title on the setup page, e.g. "Recommended for businesses". */
  tagline: z.string().min(1).max(80).optional(),
  /** One or two plain sentences under the title on the setup page. */
  summary: z.string().min(1).max(300).optional(),
  steps: z.array(nonEmpty).max(30).optional(),
  quirk: quirkName.optional(),
};

const apiKeyAuth = z.strictObject({
  ...authBase,
  type: z.literal("api_key"),
  in: z.enum(["header", "query"]),
  name: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
});

const bearerAuth = z.strictObject({ ...authBase, type: z.literal("bearer") });
const basicAuth = z.strictObject({ ...authBase, type: z.literal("basic") });
const manualTokenAuth = z.strictObject({ ...authBase, type: z.literal("manual_token") });

const oauth2CodeAuth = z.strictObject({
  ...authBase,
  type: z.literal("oauth2_code"),
  authorize_url: urlString,
  token_url: urlString,
  client: z.literal("user_owned"),
  redirect: z.enum(["loopback", "manual_code"]),
  port: z.number().int().min(1024).max(65535).optional(),
  /** Required for manual_code: the redirect URI registered at the provider (e.g. urn:ietf:wg:oauth:2.0:oob). */
  redirect_uri: z.string().max(500).optional(),
  /** How the scope list is joined in the authorize URL. Meta wants commas; the standard is a space. */
  scope_separator: z.enum(["space", "comma"]).optional(),
  pkce: z.boolean().optional(),
  /** How the token endpoint is called. Standard is POST; Meta documents only GET (parameters in the query). */
  token_http_method: z.enum(["post", "get"]).optional(),
  refresh: quirkName.optional(),
  setup_steps: z.array(nonEmpty).max(30).optional(),
});

const oauth2ClientAuth = z.strictObject({
  ...authBase,
  type: z.literal("oauth2_client"),
  token_url: urlString,
  client: z.literal("user_owned"),
  setup_steps: z.array(nonEmpty).max(30).optional(),
});

const authMethod = z.discriminatedUnion("type", [
  apiKeyAuth,
  bearerAuth,
  basicAuth,
  manualTokenAuth,
  oauth2CodeAuth,
  oauth2ClientAuth,
]);

const scope = z.strictObject({
  name: z.string().regex(/^[A-Za-z0-9_.:-]{1,100}$/),
  /** At least one of plain_tr / plain_en is required (checked on the whole recipe). */
  plain_tr: nonEmpty.optional(),
  plain_en: nonEmpty.optional(),
  risk: z.enum(["low", "medium", "high"]),
  write: z.boolean().optional(),
});

const paramValue = z.union([z.string().max(500), z.number(), z.boolean()]);

const NAME_RE = /^[A-Za-z0-9_.\[\]-]{1,64}$/;
const PATH_EXPR_RE = /^[A-Za-z0-9_.\[\]-]{1,100}$/;

const parameter = z.strictObject({
  name: z.string().regex(NAME_RE),
  in: z.enum(["path", "query"]),
  required: z.boolean().optional(),
  description: z.string().max(300).optional(),
  type: z.enum(["string", "integer", "number", "boolean", "array", "object"]).optional(),
  enum: z.array(z.string().max(100)).max(30).optional(),
  default: paramValue.optional(),
});

/** How to get the next page. `next` and `more` are dot paths into the JSON response. */
const pagination = z.strictObject({
  type: z.enum(["cursor", "offset", "link_header"]),
  /** Query parameter that carries the cursor/offset on the next request. */
  param: z.string().regex(NAME_RE).optional(),
  limit_param: z.string().regex(NAME_RE).optional(),
  next: z.string().regex(PATH_EXPR_RE).optional(),
  /** Only continue when this path is truthy (e.g. Meta's paging.next). */
  more: z.string().regex(PATH_EXPR_RE).optional(),
});

const operation = z.strictObject({
  id: idString,
  method: z.enum(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]),
  path: z.string().max(500),
  params: z.record(z.string().max(100), paramValue).optional(),
  summary_tr: nonEmpty.optional(),
  summary_en: nonEmpty.optional(),
  write: z.boolean().optional(),
  parameters: z.array(parameter).max(60).optional(),
  /** Name of the API parameter that selects response fields (e.g. "fields"). */
  fields_param: z.string().regex(NAME_RE).optional(),
  /** Permissions (scope names) this operation needs. */
  scopes: z.array(z.string()).max(20).optional(),
  /** For APIs that read through POST (e.g. GraphQL). Checked separately in recipe review. */
  read_via_post: z.boolean().optional(),
  pagination: pagination.optional(),
});

const rateLimit = z.strictObject({
  headers: z.array(z.string().regex(/^[A-Za-z0-9-]{1,64}$/)).max(10),
  quirk: quirkName.optional(),
});

export const recipeSchema = z
  .strictObject({
    id: idString,
    name: nonEmpty,
    /** "local" recipes may use localhost (test fixtures). Everything else is remote. */
    type: z.enum(["remote", "local"]).default("remote"),
    checked_at: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "must be YYYY-MM-DD"),
    docs: urlString,
    official_alternatives: z
      .strictObject({ registry_search: z.array(nonEmpty).max(10).optional() })
      .optional(),
    hosts: z.array(z.string()).min(1).max(20),
    api_version: z.string().regex(/^v?\d+(\.\d+)*$/).optional(),
    /** Path prefix of the API (e.g. /v2/shop), put before api_version. No trailing slash. */
    base_path: z.string().max(200).optional(),
    /** Port of the local fake server. Only for type: local test recipes. */
    local_port: z.number().int().min(1).max(65535).optional(),
    auth: z.strictObject({ methods: z.array(authMethod).min(1).max(10) }),
    scopes: z.array(scope).max(200).optional(),
    default_scopes: z.array(z.string()).max(50).optional(),
    operations: z.array(operation).min(1).max(1000),
    untrusted_fields: z.array(z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/)).max(100).optional(),
    test_call: idString.optional(),
    revoke_url: urlString.optional(),
    rate_limit: rateLimit.optional(),
  })
  .superRefine((recipe, ctx) => {
    const allowLocalhost = recipe.type === "local";

    if (recipe.local_port !== undefined && !allowLocalhost) {
      ctx.addIssue({ code: "custom", path: ["local_port"], message: "local_port is only for type: local recipes" });
    }
    if (recipe.base_path !== undefined) {
      const bp = recipe.base_path === "" ? null : pathProblem(recipe.base_path);
      if (bp || recipe.base_path.endsWith("/")) {
        ctx.addIssue({ code: "custom", path: ["base_path"], message: bp ?? "base_path must not end with /" });
      }
    }
    (recipe.scopes ?? []).forEach((sc, i) => {
      if (!sc.plain_tr && !sc.plain_en) {
        ctx.addIssue({ code: "custom", path: ["scopes", i], message: "a scope needs plain_tr or plain_en" });
      }
    });

    recipe.hosts.forEach((host, i) => {
      const problem = hostnameProblem(host, allowLocalhost);
      if (problem) ctx.addIssue({ code: "custom", path: ["hosts", i], message: problem });
    });
    if (new Set(recipe.hosts).size !== recipe.hosts.length) {
      ctx.addIssue({ code: "custom", path: ["hosts"], message: "duplicate hosts" });
    }

    const checkUrl = (value: string | undefined, path: (string | number)[], local: boolean) => {
      if (value === undefined) return;
      const problem = urlProblem(value, local);
      if (problem) ctx.addIssue({ code: "custom", path, message: problem });
    };
    checkUrl(recipe.docs, ["docs"], false);
    checkUrl(recipe.revoke_url, ["revoke_url"], false);

    // Client secrets and auth codes are sent to token_url, so it must be a declared host.
    recipe.auth.methods.forEach((method, i) => {
      if (method.type === "oauth2_code" || method.type === "oauth2_client") {
        const at = ["auth", "methods", i];
        if (method.type === "oauth2_code") checkUrl(method.authorize_url, [...at, "authorize_url"], allowLocalhost);
        checkUrl(method.token_url, [...at, "token_url"], allowLocalhost);
        if (urlProblem(method.token_url, allowLocalhost) !== null) return;
        if (method.type === "oauth2_code") {
          if (method.redirect === "manual_code") {
            const uri = method.redirect_uri;
            if (uri === undefined) {
              ctx.addIssue({ code: "custom", path: [...at, "redirect_uri"], message: "manual_code needs a redirect_uri" });
            } else if (!/^urn:[a-z0-9:.-]+$/i.test(uri) && urlProblem(uri, false) !== null) {
              ctx.addIssue({ code: "custom", path: [...at, "redirect_uri"], message: "redirect_uri must be a urn: or an https URL" });
            }
            if (method.port !== undefined) {
              ctx.addIssue({ code: "custom", path: [...at, "port"], message: "port is only for loopback redirects" });
            }
          } else if (method.redirect_uri !== undefined) {
            ctx.addIssue({ code: "custom", path: [...at, "redirect_uri"], message: "redirect_uri is only for manual_code" });
          }
        }
        const host = new URL(method.token_url.replace(/\{local_port\}/g, "1234").replace(/\{[a-z_]+\}/g, "x")).hostname;
        if (!recipe.hosts.includes(host)) {
          ctx.addIssue({
            code: "custom",
            path: ["auth", "methods", i, "token_url"],
            message: `token_url host "${host}" must be listed in hosts`,
          });
        }
      }
    });
    const methodIds = recipe.auth.methods.map((m) => m.id);
    if (new Set(methodIds).size !== methodIds.length) {
      ctx.addIssue({ code: "custom", path: ["auth", "methods"], message: "duplicate auth method ids" });
    }

    const opIds = new Set<string>();
    recipe.operations.forEach((op, i) => {
      const at = ["operations", i];
      if (opIds.has(op.id)) ctx.addIssue({ code: "custom", path: [...at, "id"], message: "duplicate operation id" });
      opIds.add(op.id);

      const problem = pathProblem(op.path);
      if (problem) ctx.addIssue({ code: "custom", path: [...at, "path"], message: problem });
      if (!op.summary_tr && !op.summary_en) {
        ctx.addIssue({ code: "custom", path: [...at, "summary_en"], message: "an operation needs summary_tr or summary_en" });
      }
      const placeholders = [...op.path.matchAll(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g)].map((m) => m[1]!);
      if (op.parameters) {
        const declared = new Set(op.parameters.filter((p) => p.in === "path").map((p) => p.name));
        for (const ph of placeholders) {
          if (!declared.has(ph)) ctx.addIssue({ code: "custom", path: [...at, "parameters"], message: `path placeholder {${ph}} is not declared in parameters` });
        }
        for (const name of declared) {
          if (!placeholders.includes(name)) ctx.addIssue({ code: "custom", path: [...at, "parameters"], message: `path parameter "${name}" is not in the path` });
        }
      }
      for (const sc of op.scopes ?? []) {
        if (!(recipe.scopes ?? []).some((x) => x.name === sc)) {
          ctx.addIssue({ code: "custom", path: [...at, "scopes"], message: `unknown scope "${sc}"` });
        }
      }

      const isReadMethod = op.method === "GET" || op.method === "HEAD";
      if (op.write === true) {
        if (op.read_via_post) {
          ctx.addIssue({ code: "custom", path: [...at, "read_via_post"], message: "write operations cannot be read_via_post" });
        }
      } else if (!isReadMethod) {
        if (!(op.method === "POST" && op.read_via_post === true)) {
          ctx.addIssue({
            code: "custom",
            path: [...at, "method"],
            message: `${op.method} operations must be marked write: true (only POST with read_via_post: true may read)`,
          });
        }
      } else if (op.read_via_post) {
        ctx.addIssue({ code: "custom", path: [...at, "read_via_post"], message: "read_via_post is only for POST" });
      }
    });

    if (recipe.test_call) {
      const op = recipe.operations.find((o) => o.id === recipe.test_call);
      if (!op) {
        ctx.addIssue({ code: "custom", path: ["test_call"], message: "test_call does not match any operation" });
      } else if (op.write === true) {
        ctx.addIssue({ code: "custom", path: ["test_call"], message: "test_call must be a read operation" });
      }
    }

    const scopesByName = new Map((recipe.scopes ?? []).map((s) => [s.name, s]));
    if (scopesByName.size !== (recipe.scopes ?? []).length) {
      ctx.addIssue({ code: "custom", path: ["scopes"], message: "duplicate scope names" });
    }
    (recipe.default_scopes ?? []).forEach((name, i) => {
      const s = scopesByName.get(name);
      if (!s) {
        ctx.addIssue({ code: "custom", path: ["default_scopes", i], message: `unknown scope "${name}"` });
      } else if (s.write === true) {
        ctx.addIssue({ code: "custom", path: ["default_scopes", i], message: "default scopes must not include write scopes" });
      }
    });
  });

export type Recipe = z.infer<typeof recipeSchema>;
