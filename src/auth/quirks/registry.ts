import { requestJson, RequestError } from "../../policy/request.js";
import { postToken, OAuthError, type OAuthContext, type TokenSet } from "../oauth.js";
import { debugMetaToken, type InspectContext, type TokenInfo } from "./meta-token-debug.js";
import { QUIRK_NAMES, type QuirkName } from "./names.js";

/**
 * Quirk registry (handoff §4.3). A recipe may only name a quirk; the behaviour lives here, in
 * reviewed code. A quirk that is registered but not implemented makes the sign-in method unavailable
 * (fail closed) instead of silently skipping what the recipe expects.
 */

export interface RefreshQuirk {
  name: QuirkName;
  /** Runs once after the first code exchange (e.g. turning a short-lived token into a long-lived one). */
  afterCodeExchange?(ctx: OAuthContext, tokens: TokenSet): Promise<TokenSet>;
  /** Renews the connection before the access token dies. */
  refresh(ctx: OAuthContext, current: { accessToken: string; refreshToken?: string }): Promise<TokenSet>;
}

const oauth2StandardRefresh: RefreshQuirk = {
  name: "oauth2_standard_refresh",
  async refresh(ctx, current) {
    if (!current.refreshToken) throw new OAuthError("There is no refresh token to renew with.", "invalid_grant");
    const fresh = await postToken(ctx, { grant_type: "refresh_token", refresh_token: current.refreshToken });
    // Providers that rotate refresh tokens return a new one; otherwise the old one stays valid.
    return { ...fresh, refreshToken: fresh.refreshToken ?? current.refreshToken };
  },
};

/** Meta: swap a still-valid token for a new ~60-day token (fb_exchange_token). Needs the app secret. */
function metaExchange(ctx: OAuthContext, accessToken: string): Promise<TokenSet> {
  if (!ctx.clientSecret) throw new OAuthError("This sign-in needs the app secret to renew the token.");
  return postToken(ctx, { grant_type: "fb_exchange_token", fb_exchange_token: accessToken });
}
const metaFbExchange: RefreshQuirk = {
  name: "meta_fb_exchange",
  afterCodeExchange: (ctx, tokens) => metaExchange(ctx, tokens.accessToken),
  refresh: (ctx, current) => metaExchange(ctx, current.accessToken),
};

const IG_HOST = "graph.instagram.com";

/** GET on graph.instagram.com (Instagram requires these two calls to be GETs with the token in the query). */
async function instagramGet(ctx: OAuthContext, path: string, query: Record<string, string>): Promise<TokenSet> {
  if (!ctx.recipe.hosts.includes(IG_HOST)) throw new OAuthError(`the recipe does not list ${IG_HOST}`);
  const url = new URL(`https://${IG_HOST}/${path}`);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  let data: unknown;
  try {
    data = (
      await requestJson({ url: url.toString(), allowedHosts: [IG_HOST], redact: ctx.redact, fetchImpl: ctx.fetchImpl })
    ).data;
  } catch (err) {
    if (err instanceof RequestError) {
      const dead = err.code === "http_error" && (err.status === 400 || err.status === 401) && /expired|invalid|revoked|session|OAuthException|\b190\b/i.test(err.message);
      throw new OAuthError(`Instagram rejected the token request. ${err.message}`, dead ? "invalid_grant" : "failed");
    }
    throw err;
  }
  const r = (data ?? {}) as Record<string, unknown>;
  const token = r.access_token;
  if (typeof token !== "string" || !/^[\x21-\x7e]{1,1280}$/.test(token)) throw new OAuthError("Instagram's token response was not in the expected format.");
  const secs = Number(r.expires_in);
  const expiresAt = Number.isFinite(secs) && secs > 0 ? new Date((ctx.now?.() ?? new Date()).getTime() + secs * 1000) : null;
  return { accessToken: token, expiresAt, refreshExpiresAt: null };
}

/**
 * Instagram API with Instagram Login: the code gives a 1-hour token, which is swapped once for a
 * 60-day token and then extended with ig_refresh_token (allowed once the token is 24 hours old).
 */
const instagramRefresh: RefreshQuirk = {
  name: "instagram_refresh",
  async afterCodeExchange(ctx, tokens) {
    if (!ctx.clientSecret) throw new OAuthError("This sign-in needs the app secret to get a long-lived token.");
    return instagramGet(ctx, "access_token", { grant_type: "ig_exchange_token", client_secret: ctx.clientSecret, access_token: tokens.accessToken });
  },
  refresh: (ctx, current) => instagramGet(ctx, "refresh_access_token", { grant_type: "ig_refresh_token", access_token: current.accessToken }),
};

const IMPLEMENTED_REFRESH: Partial<Record<QuirkName, RefreshQuirk>> = {
  oauth2_standard_refresh: oauth2StandardRefresh,
  meta_fb_exchange: metaFbExchange,
  instagram_refresh: instagramRefresh,
};

/** A quirk that looks at a pasted-in token when the connection is made (and again in `ae doctor`). */
export interface InspectQuirk {
  name: QuirkName;
  inspect(ctx: InspectContext, token: string): Promise<TokenInfo>;
}
const IMPLEMENTED_INSPECT: Partial<Record<QuirkName, InspectQuirk>> = {
  meta_token_debug: { name: "meta_token_debug", inspect: debugMetaToken },
};

export function getInspectQuirk(name: string): InspectQuirk | undefined {
  return (QUIRK_NAMES as readonly string[]).includes(name) ? IMPLEMENTED_INSPECT[name as QuirkName] : undefined;
}

/** Quirks that only read response headers (see rate-limit.ts), so there is nothing to run per method. */
const HEADER_QUIRKS: readonly QuirkName[] = ["meta_rate_limit"];

export function getRefreshQuirk(name: string): RefreshQuirk | undefined {
  return (QUIRK_NAMES as readonly string[]).includes(name) ? IMPLEMENTED_REFRESH[name as QuirkName] : undefined;
}

/** Quirk names that are registered in the core but have no implementation. */
export function unimplementedQuirks(): QuirkName[] {
  return QUIRK_NAMES.filter((n) => !IMPLEMENTED_REFRESH[n] && !IMPLEMENTED_INSPECT[n] && !HEADER_QUIRKS.includes(n));
}
