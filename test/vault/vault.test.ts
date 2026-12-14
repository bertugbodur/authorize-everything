import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { FileBackend, KeyringBackend, MemoryBackend, type SecretBackend } from "../../src/vault/backend.js";
import { MAX_SECRET_LENGTH, parseConnectionRef, VaultError } from "../../src/vault/names.js";
import { openVault, Vault, VaultUnavailableError } from "../../src/vault/vault.js";

const TOKEN = "TEST_TOKEN_0123456789abcdefghij";
const SECRET2 = "TEST_TOKEN_app_secret_zzzzzzzzzz";

const tempDirs: string[] = [];
async function tempHome() {
  const dir = await mkdtemp(join(tmpdir(), "ae-test-"));
  tempDirs.push(dir);
  return dir;
}
afterAll(async () => {
  for (const d of tempDirs) await rm(d, { recursive: true, force: true });
});

// A unique service name keeps the real-keychain tests away from any real connection.
const testService = `authorize-everything-test-${randomBytes(4).toString("hex")}`;
const realKeyring = new KeyringBackend(testService);
const cleanupAccounts = new Set<string>();

class TrackingKeyring extends KeyringBackend {
  override async set(account: string, value: string) {
    cleanupAccounts.add(account);
    return super.set(account, value);
  }
}
const trackedKeyring = new TrackingKeyring(testService);
afterAll(async () => {
  for (const a of cleanupAccounts) await realKeyring.delete(a).catch(() => undefined);
});

type Factory = { name: string; make: () => Promise<{ backend: SecretBackend; home: string }> };
const factories: Factory[] = [
  { name: "memory", make: async () => ({ backend: new MemoryBackend(), home: await tempHome() }) },
  {
    name: "file (insecure)",
    make: async () => {
      const home = await tempHome();
      return { backend: new FileBackend(home), home };
    },
  },
  { name: "OS keychain (real)", make: async () => ({ backend: trackedKeyring, home: await tempHome() }) },
];

describe.each(factories)("vault on $name backend", ({ make }) => {
  let vault: Vault;
  let backend: SecretBackend;
  let home: string;
  let clock = new Date("2026-12-13T12:00:00.000Z");

  beforeEach(async () => {
    ({ backend, home } = await make());
    clock = new Date("2026-12-13T12:00:00.000Z");
    vault = new Vault({ backend, home, now: () => clock });
    // The real keychain is shared between tests, so use a fresh app id each time.
  });

  const appId = () => `fake-shop-${randomBytes(3).toString("hex")}`;
  const input = (app: string, extra: Partial<Parameters<Vault["saveConnection"]>[0]> = {}) => ({
    app,
    authMethod: "api_key",
    authType: "api_key",
    hosts: ["localhost"],
    scopes: ["orders.read"],
    secrets: { token: TOKEN },
    ...extra,
  });

  it("writes, reads and deletes a secret", async () => {
    const app = appId();
    await vault.saveConnection(input(app));
    expect(await vault.getSecret(app, "default", "token")).toBe(TOKEN);
    const { deletedFields } = await vault.disconnect(app, "default");
    expect(deletedFields).toEqual(["token"]);
    expect(await vault.getSecret(app, "default", "token")).toBeNull();
    expect(await vault.list()).toEqual([]);
  });

  it("keeps each secret as its own entry", async () => {
    const app = appId();
    await vault.saveConnection(input(app, { secrets: { client_id: "client-id-value-1234", client_secret: SECRET2 } }));
    expect(await backend.get(`${app}/default/client_id`)).toBe("client-id-value-1234");
    expect(await backend.get(`${app}/default/client_secret`)).toBe(SECRET2);
  });

  it("round-trips unicode and the maximum length", async () => {
    const app = appId();
    const long = "ç€😀".repeat(100) + "x".repeat(MAX_SECRET_LENGTH - 400);
    expect(long.length).toBe(MAX_SECRET_LENGTH);
    await vault.saveConnection(input(app, { secrets: { token: long } }));
    expect(await vault.getSecret(app, "default", "token")).toBe(long);
  });

  it("rejects an oversized secret before touching the backend", async () => {
    const app = appId();
    await expect(vault.saveConnection(input(app, { secrets: { token: "x".repeat(MAX_SECRET_LENGTH + 1) } }))).rejects.toMatchObject({
      code: "too_large",
    });
    expect(await vault.getSecret(app, "default", "token")).toBeNull();
    expect(await vault.list()).toEqual([]);
  });

  it("never writes secret values into the metadata file", async () => {
    const app = appId();
    await vault.saveConnection(input(app, { secrets: { token: TOKEN, client_secret: SECRET2 } }));
    const text = await readFile(join(home, "connections.json"), "utf8");
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(SECRET2);
    expect(text).toContain(TOKEN.slice(-4)); // only the 4-character hint
  });

  it("shows no hint for short secrets", async () => {
    const app = appId();
    const rec = await vault.saveConnection(input(app, { secrets: { token: "short-secret" } }));
    expect(rec.fields.token).toEqual({});
  });

  it("supports several profiles and refuses to guess between them", async () => {
    const app = appId();
    await vault.saveConnection(input(app, { profile: "brand-a" }));
    expect(await vault.resolveProfile(app)).toBe("brand-a"); // the only one
    await vault.saveConnection(input(app, { profile: "brand-b", secrets: { token: SECRET2 } }));
    await expect(vault.resolveProfile(app)).rejects.toMatchObject({ code: "ambiguous_profile" });
    await expect(vault.resolveProfile(app, "brand-c")).rejects.toMatchObject({ code: "not_found" });
    expect(await vault.resolveProfile(app, "brand-b")).toBe("brand-b");
    expect(await vault.getSecret(app, "brand-a", "token")).toBe(TOKEN);
    expect(await vault.getSecret(app, "brand-b", "token")).toBe(SECRET2);
    await vault.disconnect(app, "brand-a");
    expect(await vault.getSecret(app, "brand-b", "token")).toBe(SECRET2); // untouched
  });

  it("reports expiry: far, soon, expired, none", async () => {
    const app = appId();
    const day = 24 * 3600 * 1000;
    const at = (days: number) => new Date(clock.getTime() + days * day);
    const far = await vault.saveConnection(input(app, { profile: "far", expiresAt: at(60) }));
    const soon = await vault.saveConnection(input(app, { profile: "soon", expiresAt: at(3.5) }));
    const gone = await vault.saveConnection(input(app, { profile: "gone", expiresAt: at(-1) }));
    const never = await vault.saveConnection(input(app, { profile: "never" }));
    expect(await vault.status(far)).toMatchObject({ expired: false, daysLeft: 60, expiresSoon: false });
    expect(await vault.status(soon)).toMatchObject({ expired: false, daysLeft: 3, expiresSoon: true });
    expect(await vault.status(gone)).toMatchObject({ expired: true, expiresSoon: false });
    expect(await vault.status(never)).toMatchObject({ expired: false, daysLeft: null, expiresSoon: false });
  });

  it("flags connections whose secret has vanished from the keychain", async () => {
    const app = appId();
    const rec = await vault.saveConnection(input(app));
    await backend.delete(`${app}/default/token`);
    expect((await vault.status(rec)).missingFields).toEqual(["token"]);
  });

  it("counts usage locally and clears it on disconnect", async () => {
    const app = appId();
    await vault.saveConnection(input(app));
    await vault.recordUse(app, "default", "list_orders");
    await vault.recordUse(app, "default", "list_orders");
    const rec = (await vault.get(app, "default"))!;
    expect(rec.usage.list_orders!.count).toBe(2);
    expect(rec.last_used_at).toBe(clock.toISOString());
    await vault.disconnect(app, "default");
    expect(await vault.get(app, "default")).toBeUndefined();
  });

  it("builds a redactor that masks the connection's secrets", async () => {
    const app = appId();
    await vault.saveConnection(input(app, { secrets: { token: TOKEN, client_secret: SECRET2 } }));
    const redact = await vault.redactorFor(app, "default");
    const out = redact(`failed with ${TOKEN} and ${SECRET2}`);
    expect(out).not.toContain(TOKEN);
    expect(out).not.toContain(SECRET2);
  });

  it("re-saving a connection replaces its secrets and drops fields it no longer has", async () => {
    const app = appId();
    await vault.saveConnection(input(app, { secrets: { token: TOKEN, client_secret: SECRET2 } }));
    const first = (await vault.get(app, "default"))!;
    clock = new Date("2026-12-14T12:00:00.000Z");
    await vault.saveConnection(input(app, { secrets: { token: "TEST_TOKEN_new_value_999999" } }));
    const second = (await vault.get(app, "default"))!;
    expect(second.created_at).toBe(first.created_at);
    expect(await vault.getSecret(app, "default", "token")).toBe("TEST_TOKEN_new_value_999999");
    expect(await vault.getSecret(app, "default", "client_secret")).toBeNull();
    expect(await vault.list()).toHaveLength(1);
  });

  it("rejects names that could escape the key namespace", async () => {
    for (const bad of ["../evil", "a/b", "Upper", "", "x".repeat(80)]) {
      await expect(vault.saveConnection(input(bad))).rejects.toMatchObject({ code: "invalid_name" });
    }
    await expect(vault.saveConnection(input(appId(), { profile: "../p" }))).rejects.toMatchObject({ code: "invalid_name" });
    await expect(vault.saveConnection(input(appId(), { secrets: { "a/b": "valueeeeee" } }))).rejects.toMatchObject({ code: "invalid_name" });
  });
});

describe("failure handling", () => {
  class FlakyBackend extends MemoryBackend {
    setCalls = 0;
    failSetOnCall = Infinity;
    failDelete = false;
    override async set(account: string, value: string) {
      this.setCalls++;
      if (this.setCalls === this.failSetOnCall) throw new VaultError("backend_failed", "boom");
      return super.set(account, value);
    }
    override async delete(account: string) {
      if (this.failDelete) throw new VaultError("backend_failed", "locked");
      return super.delete(account);
    }
  }

  it("restores the previous secrets when a save fails half-way", async () => {
    const backend = new FlakyBackend();
    const vault = new Vault({ backend, home: await tempHome() });
    const base = { app: "shop", authMethod: "m", authType: "api_key", hosts: ["localhost"], scopes: [] };
    await vault.saveConnection({ ...base, secrets: { token: "old-token-value-1", client_secret: "old-secret-value-1" } });
    backend.failSetOnCall = backend.setCalls + 2; // second write of the next save fails
    await expect(
      vault.saveConnection({ ...base, secrets: { token: "new-token-value-2", client_secret: "new-secret-value-2" } }),
    ).rejects.toThrow("boom");
    backend.failSetOnCall = Infinity;
    expect(await vault.getSecret("shop", "default", "token")).toBe("old-token-value-1");
    expect(await vault.getSecret("shop", "default", "client_secret")).toBe("old-secret-value-1");
  });

  it("keeps the metadata when a secret cannot be deleted, so the user can retry", async () => {
    const backend = new FlakyBackend();
    const vault = new Vault({ backend, home: await tempHome() });
    await vault.saveConnection({ app: "shop", authMethod: "m", authType: "api_key", hosts: ["localhost"], scopes: [], secrets: { token: TOKEN } });
    backend.failDelete = true;
    await expect(vault.disconnect("shop", "default")).rejects.toThrow("locked");
    expect(await vault.get("shop", "default")).toBeDefined();
    backend.failDelete = false;
    await vault.disconnect("shop", "default");
    expect(await vault.list()).toEqual([]);
  });

  it("refuses to continue when connections.json is corrupt instead of resetting it", async () => {
    const home = await tempHome();
    const { writeFile } = await import("node:fs/promises");
    await writeFile(join(home, "connections.json"), "{ not json");
    const vault = new Vault({ backend: new MemoryBackend(), home });
    await expect(vault.list()).rejects.toMatchObject({ code: "corrupt_metadata" });
    await expect(
      vault.saveConnection({ app: "shop", authMethod: "m", authType: "api_key", hosts: ["localhost"], scopes: [], secrets: { token: TOKEN } }),
    ).rejects.toMatchObject({ code: "corrupt_metadata" });
  });
});

describe("openVault", () => {
  class BrokenKeyring extends KeyringBackend {
    override async probe() {
      return "Secret Service is not running";
    }
  }

  it("refuses by default when there is no keychain", async () => {
    await expect(openVault({ keyring: new BrokenKeyring(), home: await tempHome() })).rejects.toBeInstanceOf(VaultUnavailableError);
    await expect(openVault({ keyring: new BrokenKeyring(), home: await tempHome() })).rejects.toThrow("--insecure-file-store");
  });

  it("falls back to the file store only when opted in, and warns", async () => {
    const warnings: string[] = [];
    const home = await tempHome();
    const vault = await openVault({ keyring: new BrokenKeyring(), home, insecureFileStore: true, warn: (m) => warnings.push(m) });
    expect(vault.backend.kind).toBe("file");
    expect(warnings[0]).toContain("WARNING");
    await vault.saveConnection({ app: "shop", authMethod: "m", authType: "api_key", hosts: ["localhost"], scopes: [], secrets: { token: TOKEN } });
    if (process.platform !== "win32") {
      expect((await stat(join(home, "secrets.json"))).mode & 0o777).toBe(0o600);
    }
  });

  it("uses the real OS keychain when it works", async () => {
    const vault = await openVault({ keyring: realKeyring, home: await tempHome() });
    expect(vault.backend.kind).toBe("keyring");
  });
});

describe("parseConnectionRef", () => {
  it("parses app and app:profile", () => {
    expect(parseConnectionRef("instagram")).toEqual({ app: "instagram" });
    expect(parseConnectionRef("instagram:brand-a")).toEqual({ app: "instagram", profile: "brand-a" });
  });
  it("rejects malformed refs", () => {
    for (const bad of ["a:b:c", "a:", ":b", "", "A:b"]) expect(() => parseConnectionRef(bad)).toThrow();
  });
});
