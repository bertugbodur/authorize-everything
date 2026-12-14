import { parseArgs } from "node:util";
import { createRedactor } from "./policy/redact.js";
import { generateRecipe } from "./openapi/to-recipe.js";
import { OpenApiError, parseOpenApi } from "./openapi/parse.js";
import type { Recipe } from "./recipes/schema.js";
import { assertProfile, parseConnectionRef, VaultError } from "./vault/names.js";
import type { WizardHandle, WizardOptions } from "./wizard/server.js";
import type { ConnectionRecord } from "./vault/store.js";
import type { Vault } from "./vault/vault.js";
import { auditConnection, DEFAULT_WINDOW_DAYS } from "./audit.js";
import { runDoctor } from "./doctor.js";
import { DIRECTORY_URL, type AlternativesResult } from "./discovery/registry.js";
import type { Catalog } from "./recipes/catalog.js";
import type { RequestJsonOptions } from "./policy/request.js";

/** Everything the CLI touches from the outside, so tests can run it without a terminal or browser. */
export interface CliIO {
  out(line: string): void;
  err(line: string): void;
  /** Asks a yes/no question. Only called when `interactive` is true. */
  confirm(question: string): Promise<boolean>;
  interactive: boolean;
  openUrl(url: string): Promise<void>;
  openVault(opts: { insecureFileStore: boolean }): Promise<Vault>;
  loadRecipe(ref: { app?: string; file?: string }): Promise<Recipe>;
  startWizard(opts: WizardOptions): Promise<WizardHandle>;
  /** Reads an OpenAPI description from an https address or a local file. No credentials are ever sent. */
  loadText?(ref: string): Promise<string>;
  /** Saves a generated recipe in the user's recipe folder; returns where. Refuses bundled ids. */
  saveRecipe?(app: string, yaml: string): Promise<string>;
  /** Every recipe file (bundled and the user's own), for audit and doctor. */
  listRecipes?(): Promise<{ id: string; source: "bundled" | "user"; recipe?: Recipe; error?: string }[]>;
  /** Looks for an official connector before connecting. Sends no credentials and no user data. */
  findAlternatives?(recipe: Recipe): Promise<AlternativesResult>;
  /** Used by `ae doctor --online`. */
  catalog?: Catalog;
  fetchImpl?: RequestJsonOptions["fetchImpl"];
  now?: () => Date;
}

export const GENERIC_APP = "_generic-openapi";

const USAGE = `authorize-everything (ae)

Usage:
  ae connect <app>                      Open the local setup page to connect an app
  ae connect _generic-openapi --openapi <https-url|file> [--server <url>] [--app-id <id>]
                                        Connect any API that has an OpenAPI 3 description
  ae keys [--json]                      List saved connections (secrets are masked)
  ae disconnect <app[:profile]>         Delete a connection's secrets and open its revoke page
  ae disconnect --all                   Delete every connection
  ae audit [--days <n>] [--json]        Compare the permissions you granted with what was used
  ae doctor [--online] [--json]         Check that everything works (--online makes one read-only test call each)
Options for connect:
  --skip-registry-check Do not look for an official connector first
  --profile <name>      Name this account (default: "default")
  --port <n>            Fixed port for the setup page (default: random)
  --recipe-file <path>  Use a recipe from outside the plugin (needs --untrusted-recipe)
  --untrusted-recipe    Acknowledge that an outside recipe decides where your key goes
  --callback-port <n>   Port for the provider's redirect back to this computer (OAuth; must match your app settings)
  --local-port <n>      Port of a local test server (test recipes only)
Options for _generic-openapi:
  --openapi <ref>       The API's OpenAPI 3 description (https address or file); never sent any key
  --server <url>        Which server of the description to use (required when it lists several)
  --app-id <id>         Name for the generated recipe (default: from the API's title)
Options:
  --yes                 Do not ask for confirmation
  --no-browser          Do not open the provider's revoke page
  --insecure-file-store Allow a plain secret file when the OS keychain is missing
  -h, --help            Show this help
`;

const safeText = createRedactor();

export async function runCli(argv: string[], io: CliIO): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        json: { type: "boolean", default: false },
        all: { type: "boolean", default: false },
        yes: { type: "boolean", default: false },
        "no-browser": { type: "boolean", default: false },
        "insecure-file-store": { type: "boolean", default: false },
        profile: { type: "string" },
        port: { type: "string" },
        "local-port": { type: "string" },
        "callback-port": { type: "string" },
        "recipe-file": { type: "string" },
        openapi: { type: "string" },
        server: { type: "string" },
        "app-id": { type: "string" },
        "untrusted-recipe": { type: "boolean", default: false },
        "skip-registry-check": { type: "boolean", default: false },
        online: { type: "boolean", default: false },
        days: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    io.err(`${(err as Error).message}\n\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  const [command, ...rest] = positionals;
  if (values.help || !command) {
    io.out(USAGE);
    return command || values.help ? 0 : 2;
  }

  try {
    switch (command) {
      case "keys":
        return await keysCommand(io, values);
      case "disconnect":
        return await disconnectCommand(io, values, rest);
      case "connect":
        return await connectCommand(io, values, rest);
      case "audit":
        return await auditCommand(io, values);
      case "doctor":
        return await doctorCommand(io, values);
      default:
        io.err(`unknown command "${command}"\n\n${USAGE}`);
        return 2;
    }
  } catch (err) {
    if (err instanceof VaultError) {
      io.err(`Error: ${err.message}`);
      return 1;
    }
    // Unknown failure: print only the message (never a stack, which could hold values).
    io.err(`Error: ${safeText((err as Error).message ?? "unexpected failure")}`);
    return 1;
  }
}

type Flags = {
  profile?: string;
  port?: string;
  "local-port"?: string;
  "callback-port"?: string;
  "recipe-file"?: string;
  openapi?: string;
  server?: string;
  "app-id"?: string;
  "untrusted-recipe": boolean;
  "skip-registry-check": boolean;
  online: boolean;
  days?: string;
  json: boolean;
  all: boolean;
  yes: boolean;
  "no-browser": boolean;
  "insecure-file-store": boolean;
};

const maskFor = (rec: ConnectionRecord, field: string) => {
  const hint = rec.fields[field]?.last4;
  return hint ? `••••${hint}` : "••••";
};

async function keysCommand(io: CliIO, flags: Flags): Promise<number> {
  const vault = await io.openVault({ insecureFileStore: flags["insecure-file-store"] });
  const records = await vault.list();

  const rows = [];
  for (const rec of records) rows.push({ rec, status: await vault.status(rec) });

  if (flags.json) {
    io.out(
      JSON.stringify(
        rows.map(({ rec, status }) => ({
          app: rec.app,
          profile: rec.profile,
          auth_type: rec.auth_type,
          scopes: rec.scopes,
          write_enabled: rec.write_enabled,
          expires_at: rec.expires_at,
          last_used_at: rec.last_used_at,
          fields: Object.fromEntries(Object.keys(rec.fields).map((f) => [f, maskFor(rec, f)])),
          ...status,
        })),
        null,
        2,
      ),
    );
    return 0;
  }

  if (rows.length === 0) {
    io.out("No connections saved.");
    return 0;
  }
  for (const { rec, status } of rows) {
    io.out(`${rec.app}:${rec.profile}  (${rec.auth_type}, ${rec.auth_method})`);
    io.out(`  secrets:   ${Object.keys(rec.fields).map((f) => `${f} ${maskFor(rec, f)}`).join(", ")}`);
    io.out(`  scopes:    ${rec.scopes.length ? rec.scopes.join(", ") : "(none)"}`);
    io.out(`  write:     ${rec.write_enabled ? "ENABLED" : "off"}`);
    io.out(`  last used: ${rec.last_used_at ?? "never"}`);
    if (status.renewable) {
      io.out(`  renewal:   automatic (${rec.refresh_strategy})${status.needsRefresh ? "; due now, happens on the next call" : ""}`);
      if (status.expired) io.out(`  expires:   RENEWAL WINDOW CLOSED on ${rec.refresh_expires_at} (reconnect)`);
      else if (status.expiresSoon) io.out(`  expires:   WARNING: renewal window closes in ${status.daysLeft} day(s) (${rec.refresh_expires_at})`);
      else if (rec.refresh_expires_at) io.out(`  expires:   renewal window closes in ${status.daysLeft} days`);
    } else if (rec.expires_at === null) io.out("  expires:   no expiry recorded");
    else if (status.expired) io.out(`  expires:   EXPIRED on ${rec.expires_at} (reconnect to renew)`);
    else if (status.expiresSoon) io.out(`  expires:   WARNING: ${status.daysLeft} day(s) left (${rec.expires_at})`);
    else io.out(`  expires:   in ${status.daysLeft} days (${rec.expires_at})`);
    if (status.missingFields.length) {
      io.out(`  WARNING:   missing from the keychain: ${status.missingFields.join(", ")} (reconnect or disconnect)`);
    }
  }
  return 0;
}

async function disconnectCommand(io: CliIO, flags: Flags, args: string[]): Promise<number> {
  if (flags.all === (args.length > 0)) {
    io.err("Give either one connection (app or app:profile) or --all.");
    return 2;
  }
  const vault = await io.openVault({ insecureFileStore: flags["insecure-file-store"] });

  let targets: ConnectionRecord[];
  if (flags.all) {
    targets = await vault.list();
  } else {
    const ref = parseConnectionRef(args[0]!);
    const profile = await vault.resolveProfile(ref.app, ref.profile);
    targets = [(await vault.get(ref.app, profile))!];
  }
  if (targets.length === 0) {
    io.out("Nothing to disconnect.");
    return 0;
  }

  io.out("This will delete:");
  for (const rec of targets) {
    const uses = Object.values(rec.usage).reduce((n, u) => n + u.count, 0);
    io.out(`  ${rec.app}:${rec.profile}  secrets: ${Object.keys(rec.fields).join(", ")}; local usage counters (${uses} call(s))`);
  }
  io.out("This cannot be undone. The provider-side access is NOT revoked by deleting local keys; use the revoke page.");

  if (!flags.yes) {
    if (!io.interactive) {
      io.err("Refusing to delete without confirmation. Re-run with --yes once the user has approved.");
      return 1;
    }
    if (!(await io.confirm("Delete these connections?"))) {
      io.out("Cancelled. Nothing was deleted.");
      return 1;
    }
  }

  const revokeUrls = new Set<string>();
  for (const rec of targets) {
    const { deletedFields } = await vault.disconnect(rec.app, rec.profile);
    io.out(`Deleted ${rec.app}:${rec.profile} (${deletedFields.length} secret(s)).`);
    if (rec.revoke_url) revokeUrls.add(rec.revoke_url);
  }

  for (const url of revokeUrls) {
    if (flags["no-browser"]) io.out(`Revoke access at: ${url}`);
    else {
      try {
        await io.openUrl(url);
        io.out(`Opened ${url} — revoke access there yourself.`);
      } catch {
        io.out(`Could not open a browser. Revoke access at: ${url}`);
      }
    }
  }
  return 0;
}

function parsePort(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new VaultError("invalid_name", `${flag} must be a port number between 1 and 65535`);
  return n;
}

async function connectCommand(io: CliIO, flags: Flags, args: string[]): Promise<number> {
  const file = flags["recipe-file"];
  if (file ? args.length > 0 : args.length !== 1) {
    io.err("Usage: ae connect <app>   (or: ae connect --recipe-file <path> --untrusted-recipe)");
    return 2;
  }
  if (file && !flags["untrusted-recipe"]) {
    io.err("A recipe from outside the plugin decides which hosts your key is sent to. Re-run with --untrusted-recipe if you wrote or reviewed it.");
    return 2;
  }
  const port = parsePort(flags.port, "--port");
  const localPort = parsePort(flags["local-port"], "--local-port");
  const callbackPort = parsePort(flags["callback-port"], "--callback-port");
  const profile = flags.profile === undefined ? undefined : assertProfile(flags.profile);

  let generated: { yaml: string } | undefined;
  let recipe: Recipe;
  if (!file && args[0] === GENERIC_APP) {
    const g = await generateFromOpenApi(io, flags, localPort);
    if (!g) return 2;
    recipe = g.recipe;
    generated = g;
  } else {
    if (flags.openapi || flags.server || flags["app-id"]) {
      io.err(`--openapi, --server and --app-id only work with: ae connect ${GENERIC_APP}`);
      return 2;
    }
    recipe = await io.loadRecipe(file ? { file } : { app: args[0]! });
  }
  if (file) {
    io.out("!!! UNTRUSTED RECIPE !!!");
    io.out(`This recipe says your key may be sent to: ${recipe.hosts.join(", ")}. Check that this is right before you continue.`);
  }
  if (recipe.type === "local" && localPort === undefined) {
    io.err("This is a local test recipe; give the test server's port with --local-port.");
    return 2;
  }

  if (!generated && !file && !flags["skip-registry-check"] && io.findAlternatives) {
    const found = await io.findAlternatives(recipe).catch(() => ({ alternatives: [], notes: ["The official-connector check failed, so it was skipped."] }) as AlternativesResult);
    for (const note of found.notes) io.out(`Note: ${note}`);
    if (found.alternatives.length) {
      io.out(`Before you connect: a connector for ${recipe.name} may already exist. These are unverified search results from public registries (anyone can list a server there), so check who runs them. The official list is ${DIRECTORY_URL}:`);
      for (const a of found.alternatives) io.out(`  - ${a.name}${a.title ? ` (${a.title})` : ""}${a.url ? ` ${a.url}` : ""}  [${a.source}]`);
      if (!flags.yes) {
        if (!io.interactive) {
          io.err("Not continuing without an answer. Re-run with --yes (or --skip-registry-check) if you still want this plugin to connect \"" + recipe.id + "\".");
          return 1;
        }
        if (!(await io.confirm("Connect with this plugin anyway?"))) {
          io.out("Cancelled. Nothing was saved.");
          return 1;
        }
      }
    }
  }

  const vault = await io.openVault({ insecureFileStore: flags["insecure-file-store"] });
  const wizard = await io.startWizard({ recipe, vault, profile, port, localPort, callbackPort });
  io.out(`Setup page for ${recipe.name} (it exists only on this computer, for 10 minutes):`);
  io.out(wizard.url);
  if (!flags["no-browser"]) {
    try {
      await io.openUrl(wizard.url);
    } catch {
      io.out("Could not open a browser; open the address above yourself.");
    }
  }
  io.out("Type your key on that page, not here. Waiting...");

  const result = await wizard.result;
  await wizard.close();
  if (result.status !== "connected") {
    io.err(result.status === "timeout" ? "Timed out. Nothing was saved." : "Closed. Nothing was saved.");
    return 1;
  }
  if (generated) {
    try {
      const where = await io.saveRecipe!(recipe.id, generated.yaml);
      io.out(`Saved the generated recipe: ${where}`);
    } catch (err) {
      // A connection without its recipe would be unusable and confusing: undo it.
      await vault.disconnect(result.app, result.profile).catch(() => undefined);
      io.err(`Could not save the recipe, so the connection was removed. ${safeText((err as Error).message)}`);
      return 1;
    }
  }
  io.out(`Connected: ${result.app}:${result.profile}`);
  io.out(result.tested ? `The test call worked (${result.shape}).` : "No test call is defined for this recipe, so the key was not tested.");
  for (const note of result.notes ?? []) io.out(`Note: ${note}`);
  io.out(`Write access: ${result.writeEnabled ? "ENABLED (every write still asks you first)" : "off"}.`);
  if (result.renewable) io.out("This connection renews its access token by itself.");
  return 0;
}

async function generateFromOpenApi(
  io: CliIO,
  flags: Flags,
  localPort: number | undefined,
): Promise<{ recipe: Recipe; yaml: string } | null> {
  if (!flags.openapi) {
    io.err(`Usage: ae connect ${GENERIC_APP} --openapi <https-url|file> [--server <url>] [--app-id <id>]`);
    return null;
  }
  if (!io.loadText || !io.saveRecipe) {
    io.err("This build cannot load OpenAPI descriptions.");
    return null;
  }
  try {
    const text = await io.loadText(flags.openapi);
    const spec = parseOpenApi(text, /^https:\/\//.test(flags.openapi) ? flags.openapi : undefined);
    const allowLocal = localPort !== undefined;
    let server = flags.server;
    if (!server) {
      if (allowLocal) {
        // Test mode: keep the description's path prefix, but point at the local test server.
        let prefix = "";
        try {
          prefix = new URL(spec.servers[0] ?? "http://x").pathname.replace(/\/+$/, "");
        } catch {
          /* no usable prefix */
        }
        server = `http://localhost:${localPort}${prefix}`;
      }
      else if (spec.servers.length === 1) server = spec.servers[0]!;
      else {
        io.err(
          spec.servers.length === 0
            ? "The description lists no server. Give the API's address with --server https://..."
            : `The description lists several servers. Choose one with --server:\n  ${spec.servers.join("\n  ")}`,
        );
        return null;
      }
    }
    const g = generateRecipe(spec, {
      server,
      appId: flags["app-id"],
      allowLocal,
      docUrl: /^https:\/\//.test(flags.openapi) ? flags.openapi : undefined,
      today: new Date().toISOString().slice(0, 10),
    });
    const reads = g.recipe.operations.filter((o) => o.write !== true).length;
    io.out(`OpenAPI description: ${spec.title || "(untitled)"}`);
    io.out(`App id: ${g.recipe.id}. ${reads} read operation(s), ${g.recipe.operations.length - reads} write operation(s) (writes stay off).`);
    io.out(`Your key will go only to: ${g.recipe.hosts.join(", ")}`);
    for (const note of g.notes) io.out(`  note: ${note}`);
    return { recipe: g.recipe, yaml: g.yaml };
  } catch (err) {
    if (err instanceof OpenApiError) {
      io.err(`Could not use the OpenAPI description: ${err.message}`);
      return null;
    }
    throw err;
  }
}

function parseDays(value: string | undefined): number {
  if (value === undefined) return DEFAULT_WINDOW_DAYS;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 3650) throw new VaultError("invalid_name", "--days must be a whole number between 1 and 3650");
  return n;
}

async function auditCommand(io: CliIO, flags: Flags): Promise<number> {
  const days = parseDays(flags.days);
  const vault = await io.openVault({ insecureFileStore: flags["insecure-file-store"] });
  const records = await vault.list();
  const recipes = new Map((await (io.listRecipes?.() ?? Promise.resolve([]))).map((r) => [r.id, r.recipe]));
  const now = io.now?.() ?? new Date();
  const entries = records.map((rec) => auditConnection(rec, recipes.get(rec.app), now, days));

  if (flags.json) {
    io.out(JSON.stringify({ window_days: days, connections: entries }, null, 2));
    return 0;
  }
  if (entries.length === 0) {
    io.out("No connections saved. Nothing to audit.");
    return 0;
  }
  io.out(`Permissions audit, last ${days} days. (Only the last-use time and the total count of each operation are stored, so "used" means "called at least once in this window".)`);
  const revokeUrls = new Set<string>();
  for (const e of entries) {
    io.out("");
    io.out(`${e.app}:${e.profile}   write: ${e.write_enabled ? "ENABLED" : "off"}`);
    io.out(`  granted:  ${e.granted.length ? e.granted.join(", ") : "(none)"}`);
    io.out(`  used:     ${e.used_scopes.length ? e.used_scopes.join(", ") : "(none)"}`);
    if (e.operations_used.length) io.out(`  called:   ${e.operations_used.map((o) => `${o.id}${o.write ? " [write]" : ""} x${o.count} (last ${o.last_at.slice(0, 10)})`).join(", ")}`);
    for (const f of e.findings) io.out(`  ${f.level === "advice" ? "-> " : "   "}${f.text}`);
    if (e.findings.some((f) => f.level === "advice") && e.revoke_url) revokeUrls.add(e.revoke_url);
  }
  if (revokeUrls.size) {
    io.out("");
    io.out("Nothing was changed. To remove permissions, use the provider's page yourself:");
    for (const url of revokeUrls) {
      io.out(`  ${url}`);
      if (!flags["no-browser"] && io.interactive) {
        try {
          await io.openUrl(url);
        } catch {
          /* the address is printed above */
        }
      }
    }
  }
  return 0;
}

async function doctorCommand(io: CliIO, flags: Flags): Promise<number> {
  if (!io.catalog || !io.listRecipes) {
    io.err("This build cannot run the doctor.");
    return 2;
  }
  const checks = await runDoctor({
    openVault: () => io.openVault({ insecureFileStore: flags["insecure-file-store"] }),
    listRecipes: io.listRecipes,
    catalog: io.catalog,
    online: flags.online,
    now: io.now?.() ?? new Date(),
    fetchImpl: io.fetchImpl,
  });
  const failed = checks.some((c) => c.level === "fail");
  if (flags.json) {
    io.out(JSON.stringify({ ok: !failed, checks }, null, 2));
    return failed ? 1 : 0;
  }
  const tag = { ok: "ok  ", warn: "WARN", fail: "FAIL" } as const;
  for (const c of checks) io.out(`[${tag[c.level]}] ${c.scope}: ${c.message}`);
  const warns = checks.filter((c) => c.level === "warn").length;
  io.out(failed ? "Problems found." : warns ? `Works, with ${warns} warning(s).` : "Everything looks fine.");
  return failed ? 1 : 0;
}
