import type { Redactor } from "../../policy/redact.js";
import { requestJson, RequestError, type RequestJsonOptions } from "../../policy/request.js";
import type { Recipe } from "../../recipes/schema.js";

/**
 * Quirk `meta_token_debug` (handoff §4.3): asks Meta's /debug_token what a token is, when it dies
 * and which permissions it really has. Used when a token is pasted in (system user tokens) and by
 * `ae doctor`. The token goes only to the recipe's Graph host, in an Authorization header (as the
 * caller's own access token) and as input_token, over https.
 */

export interface TokenInfo {
  valid: boolean;
  /** USER, PAGE, APP, SYSTEM_USER ... as Meta reports it. */
  type?: string;
  /** null = the token does not expire (system user tokens can be set this way). */
  expiresAt: Date | null;
  /** Permissions Meta says the token has. */
  scopes: string[];
  /** After this date the token can no longer read user data even if it is otherwise valid. */
  dataAccessExpiresAt: Date | null;
}

export interface InspectContext {
  recipe: Recipe;
  redact: Redactor;
  fetchImpl?: RequestJsonOptions["fetchImpl"];
  localPort?: number;
}

const GRAPH_HOST = "graph.facebook.com";

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Meta sends seconds since 1970; 0 means "never". */
function epochDate(v: unknown): Date | null {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? new Date(v * 1000) : null;
}

export async function debugMetaToken(ctx: InspectContext, token: string): Promise<TokenInfo> {
  if (!ctx.recipe.hosts.includes(GRAPH_HOST)) throw new Error(`the recipe does not list ${GRAPH_HOST}, so the token cannot be checked`);
  const version = ctx.recipe.api_version ? `/${ctx.recipe.api_version}` : "";
  const url = new URL(`https://${GRAPH_HOST}${version}/debug_token`);
  url.searchParams.set("input_token", token);

  let data: unknown;
  try {
    const res = await requestJson({
      url: url.toString(),
      headers: { authorization: `Bearer ${token}` },
      allowedHosts: [GRAPH_HOST],
      redact: ctx.redact,
      fetchImpl: ctx.fetchImpl,
    });
    data = res.data;
  } catch (err) {
    if (err instanceof RequestError) throw new Error(`Meta could not check the token. ${err.message}`);
    throw err;
  }

  const d = isObj(data) && isObj(data.data) ? data.data : null;
  if (!d || typeof d.is_valid !== "boolean") throw new Error("Meta's answer about the token was not in the expected format.");
  const scopes = Array.isArray(d.scopes) ? d.scopes.filter((s): s is string => typeof s === "string" && /^[A-Za-z0-9_.:-]{1,100}$/.test(s)).slice(0, 200) : [];
  return {
    valid: d.is_valid,
    type: typeof d.type === "string" ? d.type.slice(0, 40) : undefined,
    expiresAt: epochDate(d.expires_at),
    scopes,
    dataAccessExpiresAt: epochDate(d.data_access_expires_at),
  };
}
