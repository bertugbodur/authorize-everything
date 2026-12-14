import { createRedactor } from "../policy/redact.js";
import type { RequestJsonOptions } from "../policy/request.js";
import type { Recipe } from "../recipes/schema.js";
import { Vault } from "../vault/vault.js";
import { OAuthError, type OAuthContext, type OAuthMethod } from "./oauth.js";
import { isSelfRenewing } from "./quirks/names.js";
import { getRefreshQuirk } from "./quirks/registry.js";

/** The user must sign in again; the connection cannot renew itself. */
export class ReauthRequiredError extends Error {
  constructor(app: string, profile: string, reason: string) {
    super(`The ${app} connection (${profile}) has expired${reason ? ` (${reason})` : ""}. Reconnect with: ae connect ${app} --profile ${profile}`);
    this.name = "ReauthRequiredError";
  }
}

export interface EnsureFreshInput {
  recipe: Recipe;
  vault: Vault;
  app: string;
  profile: string;
  fetchImpl?: RequestJsonOptions["fetchImpl"];
  localPort?: number;
  now?: () => Date;
}

// One renewal at a time per connection inside this process. Rotating refresh tokens must not be used twice.
const inFlight = new Map<string, Promise<{ refreshed: boolean }>>();

/**
 * Renews the access token if it is expired or about to be (handoff §8 problem 5). Call before every
 * API call; it is cheap when nothing is due. New tokens are written to the vault; nothing is returned.
 * Throws ReauthRequiredError when the provider says the connection is dead. Transient errors keep
 * the old tokens and are rethrown.
 */
export async function ensureFresh(input: EnsureFreshInput): Promise<{ refreshed: boolean }> {
  const key = `${input.app}\u0000${input.profile}`;
  const running = inFlight.get(key);
  if (running) return running;
  const job = run(input).finally(() => inFlight.delete(key));
  inFlight.set(key, job);
  return job;
}

async function run(input: EnsureFreshInput): Promise<{ refreshed: boolean }> {
  const { recipe, vault, app, profile } = input;
  const rec = await vault.get(app, profile);
  if (!rec) throw new OAuthError(`"${app}:${profile}" is not connected`);
  if (!rec.refresh_strategy) return { refreshed: false };

  const status = await vault.status(rec);
  if (status.expired) throw new ReauthRequiredError(app, profile, "the renewal window has closed");
  if (!status.needsRefresh) return { refreshed: false };

  const method = recipe.auth.methods.find((m) => m.id === rec.auth_method);
  if (!method || method.type !== "oauth2_code") throw new OAuthError("this connection's sign-in method is no longer in the recipe");
  const quirk = getRefreshQuirk(rec.refresh_strategy);
  if (!quirk) throw new OAuthError(`the renewal method "${rec.refresh_strategy}" is not available`);

  const get = (f: string) => vault.getSecret(app, profile, f);
  const [clientId, clientSecret, accessToken, refreshToken] = await Promise.all([
    get("client_id"),
    get("client_secret"),
    get("access_token"),
    get("refresh_token"),
  ]);
  if (!clientId || !accessToken) throw new ReauthRequiredError(app, profile, "stored credentials are missing");

  const redact = createRedactor([clientId, clientSecret ?? "", accessToken, refreshToken ?? ""].filter(Boolean));
  const ctx: OAuthContext = {
    recipe,
    method: method as OAuthMethod,
    clientId,
    clientSecret: clientSecret ?? undefined,
    redact,
    fetchImpl: input.fetchImpl,
    localPort: input.localPort,
    now: input.now,
  };

  let tokens;
  try {
    tokens = await quirk.refresh(ctx, { accessToken, refreshToken: refreshToken ?? undefined });
  } catch (err) {
    if (err instanceof OAuthError && err.kind === "invalid_grant") throw new ReauthRequiredError(app, profile, "the provider rejected the renewal");
    throw err;
  }

  const secrets: Record<string, string> = { access_token: tokens.accessToken };
  if (tokens.refreshToken) secrets.refresh_token = tokens.refreshToken;
  await vault.updateTokens(app, profile, {
    secrets,
    expiresAt: tokens.expiresAt,
    refreshExpiresAt: tokens.refreshExpiresAt ?? (isSelfRenewing(rec.refresh_strategy) ? tokens.expiresAt : undefined),
  });
  return { refreshed: true };
}
