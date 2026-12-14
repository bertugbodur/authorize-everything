import { getInspectQuirk } from "../auth/quirks/registry.js";
import { applyAuth, fieldsFor, isSupported, validateSecretValue, type AuthMethod } from "../auth/adapters.js";
import { createRedactor, type Redactor } from "../policy/redact.js";
import { requestJson, RequestError, type RequestJsonOptions } from "../policy/request.js";
import { buildOperationRequest, RequestBuildError } from "../recipes/request-builder.js";
import type { Recipe } from "../recipes/schema.js";
import { MAX_SECRET_LENGTH, VaultError } from "../vault/names.js";
import type { Vault } from "../vault/vault.js";

/** User-facing failure. The message is already safe to show (redacted, no secrets). */
export class ConnectError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConnectError";
  }
}

export interface ConnectResult {
  app: string;
  profile: string;
  tested: boolean;
  httpStatus?: number;
  /** Which operation the test call used, and how long it took. */
  testOperation?: string;
  durationMs?: number;
  /** Structure only, e.g. "object with orders (list of 2)". Never raw data. */
  shape?: string;
  /** When the saved key expires (ISO date), or null when no expiry is known. */
  expiresAt?: string | null;
  writeEnabled: boolean;
  /** True when the access token renews itself. */
  renewable: boolean;
  /** Plain-language findings from checking the token (type, expiry, permissions). No secrets. */
  notes: string[];
}

/** Describes the shape of a response without echoing its (possibly private or hostile) content. */
export function describeShape(data: unknown): string {
  if (Array.isArray(data)) return `list of ${data.length}`;
  if (data && typeof data === "object") {
    const parts = Object.entries(data as Record<string, unknown>)
      .slice(0, 5)
      .map(([k, v]) => (Array.isArray(v) ? `${k.slice(0, 30)} (list of ${v.length})` : k.slice(0, 30)));
    return parts.length ? `object with ${parts.join(", ")}` : "empty object";
  }
  return data === undefined ? "empty response" : typeof data;
}

/** Host lock (§5.3): the user must have confirmed exactly the hosts the recipe lists. */
export function checkApprovedHosts(recipe: Recipe, approvedHosts: string[]): void {
  const approved = new Set(approvedHosts);
  if (approved.size !== recipe.hosts.length || !recipe.hosts.every((h) => approved.has(h))) {
    throw new ConnectError("the hosts were not confirmed");
  }
}

/** Validates the chosen permissions and says whether any of them can change data. */
export function checkScopes(recipe: Recipe, scopes: string[]): { writeEnabled: boolean } {
  const known = new Set((recipe.scopes ?? []).map((s) => s.name));
  for (const s of scopes) if (!known.has(s)) throw new ConnectError(`unknown permission "${s}"`);
  return { writeEnabled: (recipe.scopes ?? []).some((s) => scopes.includes(s.name) && s.write === true) };
}

export function findMethod(recipe: Recipe, methodId: string): AuthMethod {
  const method = recipe.auth.methods.find((m) => m.id === methodId);
  if (!method) throw new ConnectError("unknown sign-in method");
  if (!isSupported(method)) throw new ConnectError("this sign-in method is not supported yet");
  return method;
}

/** Validates the typed fields of a method. Optional empty fields are left out. */
export function collectSecrets(method: AuthMethod, typed: Record<string, string>): Record<string, string> {
  const secrets: Record<string, string> = {};
  for (const f of fieldsFor(method)) {
    const value = typed[f.name] ?? "";
    const problem = validateSecretValue(f, value);
    if (problem) throw new ConnectError(problem);
    if (value.length > MAX_SECRET_LENGTH) throw new ConnectError(`${f.label} is too long (limit ${MAX_SECRET_LENGTH} characters)`);
    if (value.length > 0) secrets[f.name] = value;
  }
  return secrets;
}

export interface FinishInput {
  recipe: Recipe;
  vault: Vault;
  method: AuthMethod;
  /** Everything to store: typed fields plus any tokens obtained. */
  secrets: Record<string, string>;
  redact: Redactor;
  scopes: string[];
  profile?: string;
  expiresAt?: Date | null;
  refreshExpiresAt?: Date | null;
  refreshStrategy?: string;
  pathParams?: Record<string, string>;
  /** Only for `type: local` test recipes. */
  localPort?: number;
  fetchImpl?: RequestJsonOptions["fetchImpl"];
}

/** Runs the recipe's test call with the new credentials and, only if it works, saves everything. */
export async function finishConnection(input: FinishInput): Promise<ConnectResult> {
  const { recipe, vault, method, secrets, redact } = input;
  const { writeEnabled } = checkScopes(recipe, input.scopes);
  redact.add(...Object.values(secrets));
  if (method.type === "basic") redact.add(`${secrets.key_id}:${secrets.key_secret}`);

  const notes: string[] = [];
  let expiresAt = input.expiresAt ?? null;
  if (method.type === "manual_token" && method.quirk) {
    const quirk = getInspectQuirk(method.quirk);
    if (!quirk) throw new ConnectError(`This sign-in method needs "${method.quirk}", which is not available.`);
    let info;
    try {
      info = await quirk.inspect({ recipe, redact, fetchImpl: input.fetchImpl, localPort: input.localPort }, secrets.token ?? "");
    } catch (err) {
      // The provider may refuse to describe this kind of token to itself. That is not proof the token is
      // bad: the test call below still has to work. Say clearly what could not be checked.
      notes.push(`The provider would not describe this token (${redact((err as Error).message).slice(0, 200)}), so its expiry and permissions are unknown. Only the test call vouches for it.`);
    }
    if (info && !info.valid) throw new ConnectError("The provider says this token is not valid (expired, revoked or wrong). Nothing was saved.");
    if (info) {
      expiresAt = info.expiresAt; // what the provider says beats what the user typed; null = does not expire
      notes.push(`Token type: ${info.type ?? "unknown"}. ${info.expiresAt ? `It expires on ${info.expiresAt.toISOString().slice(0, 10)}.` : "It does not expire."}`);
      if (info.dataAccessExpiresAt) notes.push(`Data access ends on ${info.dataAccessExpiresAt.toISOString().slice(0, 10)} unless the account owner renews it.`);
      const missing = input.scopes.filter((s) => !info.scopes.includes(s));
      if (missing.length) notes.push(`The token does NOT have these permissions you chose: ${missing.join(", ")}. Calls that need them will fail.`);
      const extraWrites = (recipe.scopes ?? []).filter((s) => s.write && info.scopes.includes(s.name) && !input.scopes.includes(s.name)).map((s) => s.name);
      if (extraWrites.length) notes.push(`The token can also change things (${extraWrites.join(", ")}). This tool will not use that unless you enable it; create a narrower token if you want to be sure.`);
    }
  }

  let tested = false;
  let httpStatus: number | undefined;
  let shape: string | undefined;
  let durationMs: number | undefined;

  const testOp = recipe.test_call ? recipe.operations.find((o) => o.id === recipe.test_call) : undefined;
  if (testOp) {
    try {
      const built = buildOperationRequest(recipe, testOp, { pathParams: input.pathParams, localPort: input.localPort });
      const auth = applyAuth(method, secrets);
      const url = new URL(built.url);
      for (const [k, v] of Object.entries(auth.query)) url.searchParams.set(k, v);
      const startedAt = Date.now();
      const res = await requestJson({
        url: url.toString(),
        method: built.method,
        headers: auth.headers,
        allowedHosts: recipe.hosts,
        allowLoopbackHttp: recipe.type === "local",
        redact,
        fetchImpl: input.fetchImpl,
      });
      tested = true;
      durationMs = Date.now() - startedAt;
      httpStatus = res.status;
      shape = describeShape(res.data);
    } catch (err) {
      if (err instanceof RequestError) throw new ConnectError(`The test call failed, nothing was saved. ${err.message}`);
      if (err instanceof RequestBuildError) throw new ConnectError(redact(err.message));
      throw new ConnectError(`The test call failed, nothing was saved. ${redact((err as Error).message)}`);
    }
  }

  try {
    const record = await vault.saveConnection({
      app: recipe.id,
      profile: input.profile,
      authMethod: method.id,
      authType: method.type,
      hosts: recipe.hosts,
      scopes: input.scopes,
      writeEnabled,
      expiresAt,
      refreshExpiresAt: input.refreshExpiresAt ?? null,
      refreshStrategy: input.refreshStrategy,
      revokeUrl: recipe.revoke_url,
      secrets,
    });
    return {
      app: record.app,
      profile: record.profile,
      tested,
      httpStatus,
      testOperation: tested ? testOp?.id : undefined,
      durationMs,
      shape,
      expiresAt: record.expires_at,
      writeEnabled,
      renewable: Boolean(input.refreshStrategy),
      notes,
    };
  } catch (err) {
    if (err instanceof VaultError) throw new ConnectError(redact(err.message));
    throw new ConnectError(`Could not save the connection. ${redact((err as Error).message)}`);
  }
}

export interface ConnectInput {
  recipe: Recipe;
  vault: Vault;
  methodId: string;
  /** field name -> value, exactly the fields of the chosen method. */
  secrets: Record<string, string>;
  scopes: string[];
  /** The hosts the user confirmed. Must be exactly the recipe's hosts. */
  approvedHosts: string[];
  profile?: string;
  expiresAt?: Date | null;
  pathParams?: Record<string, string>;
  localPort?: number;
  fetchImpl?: RequestJsonOptions["fetchImpl"];
}

/** Connects with a static credential (api key, bearer, basic, manual token). OAuth has its own flow. */
export async function connectApp(input: ConnectInput): Promise<ConnectResult> {
  const method = findMethod(input.recipe, input.methodId);
  if (method.type === "oauth2_code") throw new ConnectError("this method signs in through the provider; it needs the sign-in flow");
  checkApprovedHosts(input.recipe, input.approvedHosts);
  checkScopes(input.recipe, input.scopes);
  const secrets = collectSecrets(method, input.secrets);
  return finishConnection({
    recipe: input.recipe,
    vault: input.vault,
    method,
    secrets,
    redact: createRedactor(Object.values(secrets)),
    scopes: input.scopes,
    profile: input.profile,
    expiresAt: input.expiresAt,
    pathParams: input.pathParams,
    localPort: input.localPort,
    fetchImpl: input.fetchImpl,
  });
}
