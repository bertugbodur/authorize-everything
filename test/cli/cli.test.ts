import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { runCli, type CliIO } from "../../src/cli.js";
import { MemoryBackend } from "../../src/vault/backend.js";
import { Vault } from "../../src/vault/vault.js";

const TOKEN = "TEST_TOKEN_cli_secret_0123456789";
const SECRET2 = "TEST_TOKEN_cli_other_9876543210";
const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

let vault: Vault;
let out: string[];
let err: string[];
let opened: string[];
let answer: boolean;
let asked: string[];
let clock: Date;

function makeIO(overrides: Partial<CliIO> = {}): CliIO {
  return {
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    interactive: true,
    confirm: async (q) => (asked.push(q), answer),
    openUrl: async (u) => void opened.push(u),
    openVault: async () => vault,
    loadRecipe: async () => Promise.reject(new Error("not used in these tests")),
    startWizard: async () => Promise.reject(new Error("not used in these tests")),
    ...overrides,
  };
}
const run = (args: string[], io = makeIO()) => runCli(args, io);
const all = () => [...out, ...err].join("\n");

async function seed(app: string, profile: string, extra: Record<string, unknown> = {}) {
  await vault.saveConnection({
    app,
    profile,
    authMethod: "system_user",
    authType: "manual_token",
    hosts: ["graph.facebook.com"],
    scopes: ["instagram_basic"],
    revokeUrl: "https://www.facebook.com/settings?tab=business_tools",
    secrets: { token: TOKEN, client_secret: SECRET2 },
    ...extra,
  });
}

beforeEach(async () => {
  const home = await mkdtemp(join(tmpdir(), "ae-cli-"));
  dirs.push(home);
  clock = new Date("2026-12-13T12:00:00.000Z");
  vault = new Vault({ backend: new MemoryBackend(), home, now: () => clock });
  out = [];
  err = [];
  opened = [];
  asked = [];
  answer = true;
});

describe("ae keys", () => {
  it("says so when there is nothing", async () => {
    expect(await run(["keys"])).toBe(0);
    expect(all()).toContain("No connections");
  });

  it("lists connections with masked secrets, never full values", async () => {
    await seed("instagram", "brand-a", { expiresAt: new Date(clock.getTime() + 60 * 86400_000) });
    expect(await run(["keys"])).toBe(0);
    const text = all();
    expect(text).toContain("instagram:brand-a");
    expect(text).toContain(`••••${TOKEN.slice(-4)}`);
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(SECRET2);
    expect(text).toContain("in 60 days");
  });

  it("warns when fewer than 7 days remain, and when expired", async () => {
    await seed("soon", "default", { expiresAt: new Date(clock.getTime() + 3 * 86400_000 + 3600_000) });
    await seed("gone", "default", { expiresAt: new Date(clock.getTime() - 86400_000) });
    await run(["keys"]);
    const text = all();
    expect(text).toMatch(/WARNING: 3 day\(s\) left/);
    expect(text).toContain("EXPIRED");
  });

  it("flags secrets missing from the keychain", async () => {
    await seed("instagram", "default");
    await vault.backend.delete("instagram/default/client_secret");
    await run(["keys"]);
    expect(all()).toContain("missing from the keychain: client_secret");
  });

  it("--json is masked too", async () => {
    await seed("instagram", "default");
    await run(["keys", "--json"]);
    const text = all();
    expect(text).not.toContain(TOKEN);
    const parsed = JSON.parse(out.join("\n"));
    expect(parsed[0].fields.token).toBe(`••••${TOKEN.slice(-4)}`);
  });
});

describe("ae disconnect", () => {
  it("shows what will be deleted, asks, deletes, and opens the revoke page", async () => {
    await seed("instagram", "default");
    await vault.recordUse("instagram", "default", "list_media");
    expect(await run(["disconnect", "instagram"])).toBe(0);
    expect(asked).toHaveLength(1);
    expect(all()).toContain("token, client_secret");
    expect(all()).toContain("1 call(s)");
    expect(await vault.list()).toEqual([]);
    expect(await vault.backend.get("instagram/default/token")).toBeNull();
    expect(opened).toEqual(["https://www.facebook.com/settings?tab=business_tools"]);
  });

  it("deletes nothing when the user says no", async () => {
    await seed("instagram", "default");
    answer = false;
    expect(await run(["disconnect", "instagram"])).toBe(1);
    expect(await vault.list()).toHaveLength(1);
    expect(opened).toEqual([]);
  });

  it("refuses to delete non-interactively without --yes", async () => {
    await seed("instagram", "default");
    expect(await run(["disconnect", "instagram"], makeIO({ interactive: false }))).toBe(1);
    expect(err.join("\n")).toContain("--yes");
    expect(await vault.list()).toHaveLength(1);
  });

  it("--yes skips the question; --no-browser prints the link instead of opening it", async () => {
    await seed("instagram", "default");
    expect(await run(["disconnect", "instagram", "--yes", "--no-browser"], makeIO({ interactive: false }))).toBe(0);
    expect(asked).toHaveLength(0);
    expect(opened).toEqual([]);
    expect(all()).toContain("Revoke access at: https://www.facebook.com/settings");
  });

  it("does not guess between several profiles", async () => {
    await seed("instagram", "brand-a");
    await seed("instagram", "brand-b");
    expect(await run(["disconnect", "instagram", "--yes"])).toBe(1);
    expect(err.join("\n")).toContain("brand-a, brand-b");
    expect(await vault.list()).toHaveLength(2);
    expect(await run(["disconnect", "instagram:brand-a", "--yes", "--no-browser"])).toBe(0);
    expect((await vault.list()).map((c) => c.profile)).toEqual(["brand-b"]);
  });

  it("--all removes everything and opens each distinct revoke page once", async () => {
    await seed("instagram", "brand-a");
    await seed("instagram", "brand-b");
    await seed("shop", "default", { revokeUrl: "https://shop.example.com/revoke" });
    expect(await run(["disconnect", "--all", "--yes"])).toBe(0);
    expect(await vault.list()).toEqual([]);
    expect(opened.sort()).toEqual(["https://shop.example.com/revoke", "https://www.facebook.com/settings?tab=business_tools"]);
  });

  it("still succeeds when the browser cannot be opened", async () => {
    await seed("instagram", "default");
    const io = makeIO({ openUrl: async () => Promise.reject(new Error("no browser")) });
    expect(await run(["disconnect", "instagram", "--yes"], io)).toBe(0);
    expect(all()).toContain("Could not open a browser");
  });

  it("reports an unknown connection and bad arguments", async () => {
    expect(await run(["disconnect", "nope", "--yes"])).toBe(1);
    expect(err.join("\n")).toContain("not connected");
    expect(await run(["disconnect"])).toBe(2);
    expect(await run(["disconnect", "a", "--all"])).toBe(2);
    expect(await run(["disconnect", "../evil", "--yes"])).toBe(1);
  });

  it("never prints secret values", async () => {
    await seed("instagram", "default");
    await run(["disconnect", "instagram", "--yes", "--no-browser"]);
    expect(all()).not.toContain(TOKEN);
    expect(all()).not.toContain(SECRET2);
  });
});

describe("cli basics", () => {
  it("prints help and rejects unknown commands/flags", async () => {
    expect(await run(["--help"])).toBe(0);
    expect(out.join("\n")).toContain("ae keys");
    expect(await run([])).toBe(2);
    expect(await run(["frobnicate"])).toBe(2);
    expect(await run(["keys", "--bogus"])).toBe(2);
  });

  it("says so when this build cannot run the doctor", async () => {
    expect(await run(["doctor"])).toBe(2);
    expect(err.join("\n")).toContain("cannot run the doctor");
  });

  it("turns a missing keychain into a clear error, not a crash", async () => {
    const { VaultUnavailableError } = await import("../../src/vault/vault.js");
    const io = makeIO({ openVault: async () => Promise.reject(new VaultUnavailableError("no Secret Service")) });
    expect(await run(["keys"], io)).toBe(1);
    expect(err.join("\n")).toContain("--insecure-file-store");
  });
});
