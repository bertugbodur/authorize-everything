import { timingSafeEqual } from "node:crypto";
import type { AuthMethod } from "../auth/adapters.js";
import {
  buildAuthorizeUrl,
  exchangeCode,
  generatePkce,
  OAuthError,
  randomState,
  redirectUriFor,
  type OAuthContext,
  type OAuthMethod,
  type TokenSet,
} from "../auth/oauth.js";
import { isSelfRenewing } from "../auth/quirks/names.js";
import { getRefreshQuirk } from "../auth/quirks/registry.js";
import { createRedactor } from "../policy/redact.js";
import type { RequestJsonOptions } from "../policy/request.js";
import type { Recipe } from "../recipes/schema.js";
import type { Vault } from "../vault/vault.js";
import {
  checkApprovedHosts,
  checkScopes,
  collectSecrets,
  ConnectError,
  finishConnection,
  findMethod,
  type ConnectResult,
} from "./connect.js";

/** A sign-in that has been started and waits for the user to press Allow at the provider. */
export interface OAuthSession {
  recipe: Recipe;
  vault: Vault;
  method: OAuthMethod;
  clientId: string;
  clientSecret?: string;
  scopes: string[];
  state: string;
  verifier?: string;
  redirectUri: string;
  authorizeUrl: string;
  profile?: string;
  pathParams: Record<string, string>;
  localPort?: number;
  fetchImpl?: RequestJsonOptions["fetchImpl"];
  /** The clock used to turn "expires in N seconds" into a date. Tests set it; the default is the real time. */
  now?: () => Date;
  /** A code can be exchanged once. */
  used: boolean;
}

export interface BeginOAuthInput {
  recipe: Recipe;
  vault: Vault;
  methodId: string;
  typed: Record<string, string>;
  scopes: string[];
  approvedHosts: string[];
  /** The port the loopback callback listens on (ignored for manual_code). */
  callbackPort: number;
  profile?: string;
  pathParams?: Record<string, string>;
  localPort?: number;
  fetchImpl?: RequestJsonOptions["fetchImpl"];
  /** See OAuthSession.now. */
  now?: () => Date;
}

export function beginOAuth(input: BeginOAuthInput): OAuthSession {
  const method = findMethod(input.recipe, input.methodId) as AuthMethod;
  if (method.type !== "oauth2_code") throw new ConnectError("this is not a provider sign-in method");
  checkApprovedHosts(input.recipe, input.approvedHosts);
  checkScopes(input.recipe, input.scopes);
  const typed = collectSecrets(method, input.typed);

  const state = randomState();
  const pkce = method.pkce ? generatePkce() : undefined;
  const redirectUri = redirectUriFor(method, input.callbackPort);
  let authorizeUrl: string;
  try {
    authorizeUrl = buildAuthorizeUrl({
      recipe: input.recipe,
      method,
      clientId: typed.client_id!,
      redirectUri,
      scopes: input.scopes,
      state,
      challenge: pkce?.challenge,
      localPort: input.localPort,
    });
  } catch (err) {
    throw new ConnectError((err as Error).message);
  }
  return {
    recipe: input.recipe,
    vault: input.vault,
    method,
    clientId: typed.client_id!,
    clientSecret: typed.client_secret,
    scopes: input.scopes,
    state,
    verifier: pkce?.verifier,
    redirectUri,
    authorizeUrl,
    profile: input.profile,
    pathParams: input.pathParams ?? {},
    localPort: input.localPort,
    fetchImpl: input.fetchImpl,
    now: input.now,
    used: false,
  };
}

/** Constant-time state check (§8 problem 3). */
export function stateMatches(session: OAuthSession, given: string | null | undefined): boolean {
  if (!given) return false;
  const a = Buffer.from(session.state);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Accepts what the user pasted in manual_code mode: the bare code, or the whole redirect URL.
 * If a state is present it must match; a bare code cannot be checked (PKCE still protects it).
 */
export function parsePastedCode(session: OAuthSession, pasted: string): string {
  const code = extractCode(session, pasted);
  // A malformed paste is a typo, not an attempt: it must not use up the sign-in.
  if (!CODE_RE.test(code)) throw new ConnectError("That does not look like a code. Paste exactly what the provider showed.");
  return code;
}

const CODE_RE = /^[\x21-\x7e]{1,2048}$/;

function extractCode(session: OAuthSession, pasted: string): string {
  const text = pasted.trim();
  if (!text) throw new ConnectError("Paste the code the provider showed you.");
  if (/^[a-z][a-z0-9+.-]*:|\?/i.test(text) && (text.includes("code=") || text.includes("state="))) {
    let params: URLSearchParams;
    try {
      params = text.includes("://") ? new URL(text).searchParams : new URLSearchParams(text.replace(/^\?/, ""));
    } catch {
      throw new ConnectError("That does not look like a code or a redirect address.");
    }
    const state = params.get("state");
    if (state !== null && !stateMatches(session, state)) throw new ConnectError("That code belongs to a different sign-in attempt. Start again.");
    const code = params.get("code");
    if (!code) throw new ConnectError("No code was found in what you pasted.");
    return code.replace(/#_$/, "");
  }
  // Instagram appends "#_" to the code it shows; it is not part of the code.
  return text.replace(/#_$/, "");
}

/** Exchanges the code, runs quirks, tests the connection and saves it. */
export async function completeOAuth(session: OAuthSession, code: string): Promise<ConnectResult> {
  if (session.used) throw new ConnectError("This sign-in was already used. Start again.");
  if (!/^[\x21-\x7e]{1,2048}$/.test(code)) throw new ConnectError("The code has an unexpected format.");
  session.used = true; // a code is single-use, even when the attempt fails

  const redact = createRedactor([session.clientId, session.clientSecret ?? "", code].filter((s) => s.length >= 4));
  const ctx: OAuthContext = {
    recipe: session.recipe,
    method: session.method,
    clientId: session.clientId,
    clientSecret: session.clientSecret,
    redact,
    fetchImpl: session.fetchImpl,
    localPort: session.localPort,
    now: session.now,
  };

  let tokens: TokenSet;
  try {
    tokens = await exchangeCode(ctx, { code, redirectUri: session.redirectUri, verifier: session.verifier });
    redact.add(tokens.accessToken, tokens.refreshToken ?? "");
    const quirk = session.method.refresh ? getRefreshQuirk(session.method.refresh) : undefined;
    if (quirk?.afterCodeExchange) {
      const swapped = await quirk.afterCodeExchange(ctx, tokens);
      tokens = { ...swapped, refreshToken: swapped.refreshToken ?? tokens.refreshToken };
      redact.add(tokens.accessToken, tokens.refreshToken ?? "");
    }
  } catch (err) {
    if (err instanceof OAuthError) throw new ConnectError(`Sign-in failed, nothing was saved. ${redact(err.message)}`);
    throw new ConnectError(`Sign-in failed, nothing was saved. ${redact((err as Error).message)}`);
  }

  const secrets: Record<string, string> = { client_id: session.clientId, access_token: tokens.accessToken };
  if (session.clientSecret) secrets.client_secret = session.clientSecret;
  if (tokens.refreshToken) secrets.refresh_token = tokens.refreshToken;

  return finishConnection({
    recipe: session.recipe,
    vault: session.vault,
    method: session.method,
    secrets,
    redact,
    scopes: session.scopes,
    profile: session.profile,
    expiresAt: tokens.expiresAt,
    // A token that renews itself dies at its own expiry date; that is the date to warn about.
    refreshExpiresAt: tokens.refreshExpiresAt ?? (isSelfRenewing(session.method.refresh) ? tokens.expiresAt : null),
    refreshStrategy: session.method.refresh ?? (tokens.refreshToken ? "oauth2_standard_refresh" : undefined),
    pathParams: session.pathParams,
    localPort: session.localPort,
    fetchImpl: session.fetchImpl,
  });
}
