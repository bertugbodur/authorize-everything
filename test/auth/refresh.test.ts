import { mkdtemp, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureFresh, ReauthRequiredError } from "../../src/auth/refresh.js";
import { QUIRK_NAMES } from "../../src/auth/quirks/names.js";
import { getRefreshQuirk, unimplementedQuirks } from "../../src/auth/quirks/registry.js";
import { beginOAuth, completeOAuth } from "../../src/connect/oauth-connect.js";
import { runCli, type CliIO } from "../../src/cli.js";
import { parseRecipe } from "../../src/recipes/load.js";
import { MemoryBackend } from "../../src/vault/backend.js";
import { Vault } from "../../src/vault/vault.js";
import { startFakeOAuth, type FakeOAuth } from "../helpers/fake-oauth-server.js";

const CLIENT_ID = "fake-client-id-123";
const CLIENT_SECRET = "TEST_TOKEN_clientsecret_zzzzzzzz";
const recipe = parseRecipe(readFileSync(new URL("../fixtures/fake-oauth.yaml", import.meta.url), "utf8"));

const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

let provider: FakeOAuth;
let vault: Vault;
let clock: Date;
const HOUR = 3600_000;

beforeEach(async () => {
  provider = await startFakeOAuth({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, refreshTtl: 30 * 86400 });
  const home = await mkdtemp(join(tmpdir(), "ae-refresh-"));
  dirs.push(home);
  clock = new Date();
  vault = new Vault({ backend: new MemoryBackend(), home, now: () => clock });
});
afterEach(() => provider.close());

/** Signs in without a browser: begin, press Allow at the provider, complete with the code. */
async function signIn(methodId = "oauth_secret", profile = "default") {
  const session = beginOAuth({
    recipe,
    vault,
    methodId,
    typed: { client_id: CLIENT_ID, client_secret: CLIENT_SECRET },
    scopes: ["orders.read"],
    approvedHosts: recipe.hosts,
    callbackPort: 53999,
    profile,
    localPort: provider.port,
  });
  const shown = await provider.authorize(session.authorizeUrl);
  const code = new URL(shown.location!).searchParams.get("code")!;
  await completeOAuth(session, code);
}
const refreshNow = (extra: object = {}) =>
  ensureFresh({ recipe, vault, app: "fake-oauth", profile: "default", localPort: provider.port, now: () => clock, ...extra });
const secret = (f: string) => vault.getSecret("fake-oauth", "default", f);
const grants = () => provider.tokenRequests.map((r) => r.grant);

describe("renewal when the access token is about to expire", () => {
  it("does nothing while the token is fresh", async () => {
    await signIn();
    const before = await secret("access_token");
    expect(await refreshNow()).toEqual({ refreshed: false });
    expect(grants()).toEqual(["authorization_code"]);
    expect(await secret("access_token")).toBe(before);
  });

  it("renews inside the 5-minute margin, rotates the refresh token, keeps the client credentials", async () => {
    await signIn();
    const oldAccess = (await secret("access_token"))!;
    const oldRefresh = (await secret("refresh_token"))!;
    clock = new Date(clock.getTime() + HOUR - 60_000); // 1 minute before expiry

    expect(await refreshNow()).toEqual({ refreshed: true });
    expect(grants()).toEqual(["authorization_code", "refresh_token"]);
    const newAccess = (await secret("access_token"))!;
    expect(newAccess).not.toBe(oldAccess);
    expect(newAccess).toContain("renewed");
    expect(await secret("refresh_token")).not.toBe(oldRefresh);
    expect(await secret("client_id")).toBe(CLIENT_ID);
    expect(await secret("client_secret")).toBe(CLIENT_SECRET);
    expect(provider.validAccessTokens()).toContain(newAccess);

    const rec = (await vault.get("fake-oauth", "default"))!;
    expect(Date.parse(rec.expires_at!)).toBe(clock.getTime() + HOUR);
    expect(rec.fields.access_token!.last4).toBe(newAccess.slice(-4));
    // the new token is valid again: nothing is due right now
    expect(await refreshNow()).toEqual({ refreshed: false });
  });

  it("renews an access token that is already expired", async () => {
    await signIn();
    clock = new Date(clock.getTime() + 5 * HOUR);
    const rec = (await vault.get("fake-oauth", "default"))!;
    const status = await vault.status(rec);
    expect(status).toMatchObject({ renewable: true, needsRefresh: true, expired: false });
    expect(await refreshNow()).toEqual({ refreshed: true });
  });

  it("renews once even when many calls ask at the same time", async () => {
    await signIn();
    clock = new Date(clock.getTime() + HOUR);
    const results = await Promise.all(Array.from({ length: 6 }, () => refreshNow()));
    expect(results.every((r) => r.refreshed)).toBe(true);
    expect(grants().filter((g) => g === "refresh_token")).toHaveLength(1);
  });

  it("renews the Meta way (swap the current token) without a refresh token", async () => {
    await signIn("oauth_meta");
    const first = (await secret("access_token"))!;
    expect(first).toContain("longlived");
    clock = new Date(clock.getTime() + 5184000_000 - 60_000);
    expect(await refreshNow()).toEqual({ refreshed: true });
    expect(grants().slice(-1)).toEqual(["fb_exchange_token"]);
    expect(await secret("access_token")).not.toBe(first);
    expect(provider.validAccessTokens()).toContain((await secret("access_token"))!);
  });
});

describe("when renewal is impossible", () => {
  it("asks the user to reconnect if the provider revoked the refresh token, and keeps the stored data", async () => {
    await signIn();
    const before = await secret("access_token");
    provider.revokeRefreshTokens();
    clock = new Date(clock.getTime() + HOUR);
    const err = await refreshNow().catch((e) => e);
    expect(err).toBeInstanceOf(ReauthRequiredError);
    expect(err.message).toContain("ae connect fake-oauth --profile default");
    expect(err.message).not.toMatch(/TEST_TOKEN_/); // the provider's reflected secrets are not shown
    expect(await secret("access_token")).toBe(before);
    expect(await vault.get("fake-oauth", "default")).toBeDefined();
  });

  it("does not even call the provider once the refresh token's own deadline has passed", async () => {
    await signIn();
    clock = new Date(clock.getTime() + 31 * 86400_000);
    const err = await refreshNow().catch((e) => e);
    expect(err).toBeInstanceOf(ReauthRequiredError);
    expect(grants()).toEqual(["authorization_code"]);
  });

  it("keeps the old tokens on a temporary provider error and lets the caller retry", async () => {
    await signIn();
    const before = await secret("access_token");
    const refresh = await secret("refresh_token");
    clock = new Date(clock.getTime() + HOUR);
    provider.mode.tokenStatus = 503;
    const err = await refreshNow().catch((e) => e);
    expect(err).not.toBeInstanceOf(ReauthRequiredError);
    expect(err.message).toContain("503");
    expect(await secret("access_token")).toBe(before);
    expect(await secret("refresh_token")).toBe(refresh);

    provider.mode.tokenStatus = undefined;
    expect(await refreshNow()).toEqual({ refreshed: true });
  });

  it("leaves non-renewable connections alone", async () => {
    await vault.saveConnection({
      app: "fake-oauth",
      authMethod: "oauth_secret",
      authType: "oauth2_code",
      hosts: ["localhost"],
      scopes: [],
      secrets: { client_id: CLIENT_ID, access_token: "TEST_TOKEN_static_token_value" },
      expiresAt: new Date(clock.getTime() - HOUR),
    });
    expect(await refreshNow()).toEqual({ refreshed: false });
    expect(provider.tokenRequests).toHaveLength(0);
  });
});

describe("status and ae keys for renewable connections", () => {
  const cliIO = (out: string[]): CliIO => ({
    out: (l) => out.push(l),
    err: (l) => out.push(l),
    interactive: false,
    confirm: async () => true,
    openUrl: async () => undefined,
    openVault: async () => vault,
    loadRecipe: async () => recipe,
    startWizard: async () => Promise.reject(new Error("unused")),
  });

  it("does not nag about the short access-token lifetime; shows automatic renewal", async () => {
    await signIn();
    const out: string[] = [];
    await runCli(["keys"], cliIO(out));
    const text = out.join("\n");
    expect(text).toContain("renewal:   automatic (oauth2_standard_refresh)");
    expect(text).not.toContain("WARNING");
    expect(text).not.toMatch(/TEST_TOKEN_/);
    expect(text).toContain("renewal window closes in 30 days");
  });

  it("warns when the renewal window is about to close, and when it has closed", async () => {
    await signIn();
    clock = new Date(clock.getTime() + 26 * 86400_000);
    let out: string[] = [];
    await runCli(["keys"], cliIO(out));
    expect(out.join("\n")).toMatch(/WARNING: renewal window closes in 4 day/);
    clock = new Date(clock.getTime() + 10 * 86400_000);
    out = [];
    await runCli(["keys"], cliIO(out));
    expect(out.join("\n")).toContain("RENEWAL WINDOW CLOSED");
  });
});

describe("quirk registry", () => {
  it("implements every registered quirk (Phase 5)", () => {
    expect(getRefreshQuirk("oauth2_standard_refresh")).toBeDefined();
    expect(getRefreshQuirk("meta_fb_exchange")).toBeDefined();
    expect(getRefreshQuirk("instagram_refresh")).toBeDefined();
    expect(unimplementedQuirks()).toEqual([]);
    expect([...QUIRK_NAMES].length).toBe(5);
  });
  it("never resolves a name that is not registered", () => {
    for (const bad of ["run_code", "constructor", "__proto__", ""]) expect(getRefreshQuirk(bad)).toBeUndefined();
  });
});

describe("vault.updateTokens", () => {
  it("restores the previous tokens if saving fails half-way", async () => {
    class Flaky extends MemoryBackend {
      fail = false;
      calls = 0;
      override async set(a: string, v: string) {
        if (this.fail && ++this.calls === 2) throw new Error("boom");
        return super.set(a, v);
      }
    }
    const backend = new Flaky();
    const v = new Vault({ backend, home: await mkdtemp(join(tmpdir(), "ae-ut-")) });
    dirs.push(v.store.path);
    await v.saveConnection({
      app: "x",
      authMethod: "m",
      authType: "oauth2_code",
      hosts: ["localhost"],
      scopes: [],
      secrets: { access_token: "old-access-token-1", refresh_token: "old-refresh-token-1" },
    });
    backend.fail = true;
    await expect(
      v.updateTokens("x", "default", { secrets: { access_token: "new-access-token-2", refresh_token: "new-refresh-token-2" }, expiresAt: null }),
    ).rejects.toThrow("boom");
    backend.fail = false;
    expect(await v.getSecret("x", "default", "access_token")).toBe("old-access-token-1");
    expect(await v.getSecret("x", "default", "refresh_token")).toBe("old-refresh-token-1");
  });
});
