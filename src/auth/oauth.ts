import { createHash, randomBytes } from "node:crypto";
import type { Redactor } from "../policy/redact.js";
import { requestJson, RequestError, type RequestJsonOptions } from "../policy/request.js";
import type { Recipe } from "../recipes/schema.js";
import { MAX_SECRET_LENGTH } from "../vault/names.js";
import type { AuthMethod } from "./adapters.js";

/**
 * OAuth 2 authorization-code building blocks (handoff §8 problems 2, 3, 5).
 * The user brings their own client (client id/secret from their developer app).
 */

export type OAuthMethod = Extract<AuthMethod, { type: "oauth2_code" }>;

export interface OAuthContext {
  recipe: Recipe;
  method: OAuthMethod;
  clientId: string;
  clientSecret?: string;
  redact: Redactor;
  fetchImpl?: RequestJsonOptions["fetchImpl"];
  /** Only for `type: local` test recipes. */
  localPort?: number;
  now?: () => Date;
}

export interface TokenSet {
  accessToken: string;
  refreshToken?: string;
  expiresAt: Date | null;
  /** Only set when the provider says when the refresh token itself dies. */
  refreshExpiresAt: Date | null;
}

export class OAuthError extends Error {
  constructor(
    message: string,
    /** invalid_grant: the code/refresh token is dead and the user must sign in again. */
    readonly kind: "invalid_grant" | "failed" = "failed",
  ) {
    super(message);
    this.name = "OAuthError";
  }
}

export const DEFAULT_CALLBACK_PORT = 53682;

const b64url = (buf: Buffer) => buf.toString("base64url");

export function randomState(): string {
  return b64url(randomBytes(32));
}

/** PKCE (RFC 7636), S256 only. */
export function generatePkce(): { verifier: string; challenge: string } {
  const verifier = b64url(randomBytes(48)); // 64 chars
  return { verifier, challenge: b64url(createHash("sha256").update(verifier).digest()) };
}

export function expandTemplate(template: string, recipe: Recipe, localPort?: number): string {
  return template.replace(/\{([a-z_]+)\}/g, (_m, name: string) => {
    if (name === "api_version" && recipe.api_version) return recipe.api_version;
    if (name === "local_port" && localPort) return String(localPort);
    throw new OAuthError(`the recipe URL uses an unknown placeholder {${name}}`);
  });
}

export function redirectUriFor(method: OAuthMethod, callbackPort: number): string {
  return method.redirect === "manual_code" ? method.redirect_uri! : `http://localhost:${callbackPort}/callback`;
}

export function buildAuthorizeUrl(input: {
  recipe: Recipe;
  method: OAuthMethod;
  clientId: string;
  redirectUri: string;
  scopes: string[];
  state: string;
  challenge?: string;
  localPort?: number;
}): string {
  const url = new URL(expandTemplate(input.method.authorize_url, input.recipe, input.localPort));
  const p = url.searchParams;
  p.set("response_type", "code");
  p.set("client_id", input.clientId);
  p.set("redirect_uri", input.redirectUri);
  if (input.scopes.length) p.set("scope", input.scopes.join(input.method.scope_separator === "comma" ? "," : " "));
  p.set("state", input.state);
  if (input.challenge) {
    p.set("code_challenge", input.challenge);
    p.set("code_challenge_method", "S256");
  }
  return url.toString();
}

const TOKEN_CHARS = /^[\x21-\x7e]+$/;

function validToken(v: unknown): v is string {
  return typeof v === "string" && v.length > 0 && v.length <= MAX_SECRET_LENGTH && TOKEN_CHARS.test(v);
}

function secondsFromNow(ctx: OAuthContext, seconds: unknown): Date | null {
  const n = typeof seconds === "string" ? Number(seconds) : seconds;
  if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) return null;
  return new Date((ctx.now?.() ?? new Date()).getTime() + n * 1000);
}

/** POSTs a form to the recipe's token_url (host-locked, redacted) and parses the token response. */
export async function postToken(ctx: OAuthContext, form: Record<string, string>): Promise<TokenSet> {
  const body: Record<string, string> = { ...form, client_id: ctx.clientId };
  if (ctx.clientSecret) body.client_secret = ctx.clientSecret;

  let data: unknown;
  try {
    const tokenUrl = new URL(expandTemplate(ctx.method.token_url, ctx.recipe, ctx.localPort));
    const viaGet = ctx.method.token_http_method === "get";
    if (viaGet) for (const [k, v] of Object.entries(body)) tokenUrl.searchParams.set(k, v);
    const res = await requestJson({
      url: tokenUrl.toString(),
      method: viaGet ? "GET" : "POST",
      ...(viaGet ? {} : { form: body }),
      allowedHosts: ctx.recipe.hosts,
      allowLoopbackHttp: ctx.recipe.type === "local",
      redact: ctx.redact,
      fetchImpl: ctx.fetchImpl,
    });
    data = res.data;
  } catch (err) {
    if (err instanceof RequestError) {
      const dead = err.code === "http_error" && (err.status === 400 || err.status === 401) && /invalid_grant|expired|revoked/i.test(err.message);
      throw new OAuthError(`The provider rejected the token request. ${err.message}`, dead ? "invalid_grant" : "failed");
    }
    throw err;
  }

  let r = (data ?? {}) as Record<string, unknown>;
  // Instagram wraps the first token answer as {"data":[{"access_token":...,"user_id":...}]}.
  if (Array.isArray(r.data) && r.data.length > 0 && typeof r.data[0] === "object" && r.data[0] !== null) r = r.data[0] as Record<string, unknown>;
  if (!validToken(r.access_token)) throw new OAuthError("The provider's token response was not in the expected format.");
  const refreshToken = r.refresh_token === undefined ? undefined : validToken(r.refresh_token) ? r.refresh_token : null;
  if (refreshToken === null) throw new OAuthError("The provider's refresh token was not in the expected format.");
  return {
    accessToken: r.access_token,
    refreshToken,
    expiresAt: secondsFromNow(ctx, r.expires_in),
    refreshExpiresAt: secondsFromNow(ctx, r.refresh_token_expires_in ?? r.refresh_expires_in),
  };
}

export function exchangeCode(ctx: OAuthContext, input: { code: string; redirectUri: string; verifier?: string }): Promise<TokenSet> {
  const form: Record<string, string> = { grant_type: "authorization_code", code: input.code, redirect_uri: input.redirectUri };
  if (input.verifier) form.code_verifier = input.verifier;
  return postToken(ctx, form);
}
