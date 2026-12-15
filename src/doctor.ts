import { getInspectQuirk } from "./auth/quirks/registry.js";
import { isSupported } from "./auth/adapters.js";
import { unimplementedQuirks } from "./auth/quirks/registry.js";
import { createRedactor } from "./policy/redact.js";
import { runRead, type CallDeps } from "./gateway/call.js";
import { ResponseCache } from "./gateway/response.js";
import type { Catalog } from "./recipes/catalog.js";
import type { Recipe } from "./recipes/schema.js";
import type { Vault } from "./vault/vault.js";
import type { RequestJsonOptions } from "./policy/request.js";

/**
 * `ae doctor` (handoff §6.5): checks that the pieces work. Offline by default; with `online` it also
 * makes one read-only test call per connection and asks Meta about pasted-in tokens.
 */

export type Level = "ok" | "warn" | "fail";
export interface Check {
  level: Level;
  scope: string;
  message: string;
}

export const STALE_MONTHS = 18;
/** The oldest Node the plugin runs on: its HTTP client (undici 8) needs 22.19. */
export const MIN_NODE = { major: 22, minor: 19 } as const;

/** True when `version` ("22.19.0", "v24.1.2") is at least MIN_NODE. */
export function nodeIsSupported(version: string): boolean {
  const [major = 0, minor = 0] = version.replace(/^v/, "").split(".").map(Number);
  return major > MIN_NODE.major || (major === MIN_NODE.major && minor >= MIN_NODE.minor);
}

export interface DoctorInput {
  /** Rejects when the keychain cannot be used. */
  openVault: () => Promise<Vault>;
  listRecipes: () => Promise<{ id: string; source: "bundled" | "user"; recipe?: Recipe; error?: string }[]>;
  catalog: Catalog;
  online: boolean;
  now: Date;
  nodeVersion?: string;
  fetchImpl?: RequestJsonOptions["fetchImpl"];
  localPort?: number;
}

function monthsBetween(from: Date, to: Date): number {
  return (to.getFullYear() - from.getFullYear()) * 12 + (to.getMonth() - from.getMonth()) - (to.getDate() < from.getDate() ? 1 : 0);
}

export async function runDoctor(input: DoctorInput): Promise<Check[]> {
  const checks: Check[] = [];
  const add = (level: Level, scope: string, message: string) => checks.push({ level, scope, message });

  // ---- environment
  const nodeVersion = input.nodeVersion ?? process.versions.node;
  if (nodeIsSupported(nodeVersion)) add("ok", "node", `Node ${nodeVersion}`);
  else add("fail", "node", `Node ${nodeVersion} is too old; Node ${MIN_NODE.major}.${MIN_NODE.minor} or newer is needed.`);

  // ---- recipes
  const recipes = await input.listRecipes();
  if (recipes.length === 0) add("warn", "recipes", "No recipes were found.");
  for (const r of recipes) {
    const scope = `recipe ${r.id}`;
    if (!r.recipe) {
      add("fail", scope, `Not valid (${r.source}): ${r.error}`);
      continue;
    }
    const problems: string[] = [];
    const unusable = r.recipe.auth.methods.filter((m) => !isSupported(m)).map((m) => m.id);
    if (unusable.length) problems.push(`sign-in method(s) not supported yet: ${unusable.join(", ")}`);
    const age = monthsBetween(new Date(`${r.recipe.checked_at}T00:00:00Z`), input.now);
    if (age >= STALE_MONTHS) problems.push(`last checked ${r.recipe.checked_at} (${age} months ago)${r.recipe.api_version ? `; re-verify the API version ${r.recipe.api_version}` : ""}`);
    if (problems.length) add("warn", scope, problems.join("; "));
    else add("ok", scope, `valid (${r.source}), ${r.recipe.operations.length} operation(s), checked ${r.recipe.checked_at}`);
  }
  const missingQuirks = unimplementedQuirks();
  if (missingQuirks.length) add("warn", "quirks", `Registered but not implemented: ${missingQuirks.join(", ")}`);

  // ---- keychain
  let vault: Vault;
  try {
    vault = await input.openVault();
    add(vault.backend.kind === "keyring" ? "ok" : "warn", "keychain", vault.backend.kind === "keyring" ? "The OS keychain works." : `Secrets are in a plain file (${vault.backend.kind}). Prefer the OS keychain.`);
  } catch (err) {
    add("fail", "keychain", createRedactor()((err as Error).message));
    return checks;
  }

  // ---- connections
  const connections = await vault.list();
  if (connections.length === 0) add("ok", "connections", "Nothing is connected.");
  const cache = new ResponseCache();
  for (const rec of connections) {
    const scope = `${rec.app}:${rec.profile}`;
    const status = await vault.status(rec);
    const recipe = recipes.find((r) => r.id === rec.app)?.recipe;
    const problems: string[] = [];
    const state = { level: "ok" as Level };
    const bump = (l: Level, msg: string) => {
      problems.push(msg);
      if (l === "fail" || state.level === "ok") state.level = l;
    };

    if (status.missingFields.length) bump("fail", `secret(s) missing from the keychain: ${status.missingFields.join(", ")}. Reconnect or disconnect.`);
    if (status.expired) bump("fail", status.renewable ? "the renewal window has closed; reconnect." : "the key has expired; reconnect.");
    else if (status.expiresSoon) bump("warn", `${status.renewable ? "renewal window closes" : "expires"} in ${status.daysLeft} day(s)`);
    if (!recipe) bump("fail", "its recipe is missing or invalid, so calls cannot run");
    else if (!rec.hosts.includes(recipe.hosts[0]!)) bump("fail", `the recipe now sends keys to ${recipe.hosts[0]}, which you did not confirm; calls are blocked until you reconnect`);
    else if (!recipe.auth.methods.some((m) => m.id === rec.auth_method)) bump("fail", "its sign-in method is no longer in the recipe");

    if (input.online && recipe && state.level !== "fail") {
      const redact = createRedactor(await vault.secretValues(rec.app, rec.profile));
      try {
        const method = recipe.auth.methods.find((m) => m.id === rec.auth_method);
        const quirk = method?.type === "manual_token" && method.quirk ? getInspectQuirk(method.quirk) : undefined;
        if (quirk) {
          const token = (await vault.getSecret(rec.app, rec.profile, "token")) ?? "";
          const info = await quirk.inspect({ recipe, redact, fetchImpl: input.fetchImpl, localPort: input.localPort }, token);
          if (!info.valid) bump("fail", "the provider says the token is not valid");
          else {
            const days = info.expiresAt ? Math.floor((info.expiresAt.getTime() - input.now.getTime()) / 86_400_000) : null;
            problems.push(`token valid (${info.type ?? "unknown type"}), ${days === null ? "does not expire" : `${days} day(s) left`}`);
            if (days !== null && days < 7) bump("warn", "the token expires within a week");
          }
        }
        if (recipe.test_call) {
          const deps: CallDeps = { vault, catalog: input.catalog, cache, fetchImpl: input.fetchImpl, localPort: input.localPort, maxRetries: 0, now: () => input.now };
          const res = await runRead(deps, { app: rec.app, profile: rec.profile, operation_id: recipe.test_call });
          problems.push(`test call ${recipe.test_call} worked (HTTP ${String(res.status)})`);
        }
      } catch (err) {
        bump("fail", `online check failed: ${redact((err as Error).message).slice(0, 300)}`);
      }
    } else if (input.online && state.level === "fail") problems.push("online check skipped");

    add(state.level, scope, problems.length ? problems.join("; ") : "looks fine (offline check: dates and keychain only; use --online to test the key)");
  }
  return checks;
}
