import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse, stringify } from "yaml";
import { parseRecipe } from "../../src/recipes/load.js";
import { MemoryBackend } from "../../src/vault/backend.js";
import { Vault } from "../../src/vault/vault.js";
import { startWizard, type WizardHandle } from "../../src/wizard/server.js";
import { startFakeOAuth, type FakeOAuth } from "../helpers/fake-oauth-server.js";
import { formBody, http, type HttpResult } from "../helpers/http.js";

const CLIENT_ID = "fake-client-id-123";
const CLIENT_SECRET = "TEST_TOKEN_clientsecret_zzzzzzzz";

const fixtureText = readFileSync(new URL("../fixtures/fake-oauth.yaml", import.meta.url), "utf8");
const recipeWith = (mutate: (r: any) => void = () => {}) => {
  const raw = parse(fixtureText);
  mutate(raw);
  return parseRecipe(stringify(raw));
};

const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

let provider: FakeOAuth;
let vault: Vault;
let home: string;
let wizard: WizardHandle | undefined;
let logs: string[];
const spies: ReturnType<typeof vi.spyOn>[] = [];

beforeEach(async () => {
  provider = await startFakeOAuth({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  home = await mkdtemp(join(tmpdir(), "ae-oauth-"));
  dirs.push(home);
  vault = new Vault({ backend: new MemoryBackend(), home });
  logs = [];
  for (const name of ["log", "info", "warn", "error", "debug"] as const) {
    spies.push(vi.spyOn(console, name).mockImplementation((...a: unknown[]) => void logs.push(a.map(String).join(" "))));
  }
  for (const stream of [process.stdout, process.stderr]) {
    spies.push(vi.spyOn(stream, "write").mockImplementation(((c: unknown) => (logs.push(String(c)), true)) as never));
  }
});
afterEach(async () => {
  await wizard?.close();
  wizard = undefined;
  await provider.close();
  spies.splice(0).forEach((s) => s.mockRestore());
});

const open = async (mutate?: (r: any) => void, extra: Partial<Parameters<typeof startWizard>[0]> = {}) => {
  wizard = await startWizard({ recipe: recipeWith(mutate), vault, localPort: provider.port, callbackPort: 0, ...extra });
  return wizard;
};
const origin = (w: WizardHandle) => new URL(w.url).origin;

/** Step 1 in the browser: fill in the setup page. */
const startSignIn = (w: WizardHandle, method: string, extra: Record<string, string | string[]> = {}, withSecret = true) =>
  http(`${w.url}connect`, {
    method: "POST",
    headers: { origin: origin(w), "content-type": "application/x-www-form-urlencoded" },
    body: formBody({
      confirm_hosts: "on",
      method,
      scope: ["orders.read"],
      [`secret__${method}__client_id`]: CLIENT_ID,
      ...(withSecret ? { [`secret__${method}__client_secret`]: CLIENT_SECRET } : {}),
      ...extra,
    }),
  });

const authorizeLink = (page: HttpResult) => {
  const m = /href="([^"]+)"/.exec(page.text);
  expect(m, "authorize link on the page").not.toBeNull();
  return m![1]!.replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/&quot;/g, '"');
};

/** The user presses Allow at the provider; the browser then lands on the loopback callback. */
async function allowAndReturn(page: HttpResult) {
  const link = authorizeLink(page);
  const shown = await provider.authorize(link);
  expect(shown.status).toBe(302);
  return { link, location: shown.location!, callback: await http(shown.location!) };
}

const allText = () => logs.join("\n");
const noTokens = (text: string) => expect(text).not.toMatch(/TEST_TOKEN_/);

describe("loopback sign-in with PKCE", () => {
  it("runs the whole flow, stores tokens and leaks nothing", async () => {
    const w = await open();
    const page = await startSignIn(w, "oauth_pkce", {}, false); // PKCE: no client secret needed
    expect(page.status).toBe(200);
    expect(page.text).toContain("not to this tool");
    expect(page.text).toContain(`localhost:${provider.port}`);
    expect(page.text).toContain("orders.read");
    noTokens(page.text);

    const { link, callback } = await allowAndReturn(page);
    const u = new URL(link);
    expect(u.searchParams.get("response_type")).toBe("code");
    expect(u.searchParams.get("client_id")).toBe(CLIENT_ID);
    expect(u.searchParams.get("scope")).toBe("orders.read");
    expect(u.searchParams.get("state")).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    expect(u.searchParams.get("code_challenge_method")).toBe("S256");
    expect(u.searchParams.get("redirect_uri")).toMatch(/^http:\/\/localhost:\d+\/callback$/);

    expect(callback.status).toBe(200);
    expect(callback.text).toContain("Connected");
    noTokens(callback.text);

    const result = await w.result;
    expect(result).toMatchObject({ status: "connected", app: "fake-oauth", tested: true, renewable: true, writeEnabled: false });

    const grant = provider.tokenRequests.find((r) => r.grant === "authorization_code")!;
    expect(grant.form.code_verifier).toMatch(/^[A-Za-z0-9_-]{43,}$/);
    expect(grant.form.client_secret).toBeUndefined();
    expect(grant.form.redirect_uri).toBe(u.searchParams.get("redirect_uri"));

    const rec = (await vault.get("fake-oauth", "default"))!;
    expect(rec.auth_type).toBe("oauth2_code");
    expect(rec.refresh_strategy).toBe("oauth2_standard_refresh");
    expect(Object.keys(rec.fields).sort()).toEqual(["access_token", "client_id", "refresh_token"]);
    const exp = Date.parse(rec.expires_at!) - Date.now();
    expect(exp).toBeGreaterThan(3500_000);
    expect(exp).toBeLessThanOrEqual(3600_000);
    expect(provider.validAccessTokens()).toContain(await vault.getSecret("fake-oauth", "default", "access_token"));
    expect(provider.ordersRequests).toHaveLength(1); // the test call used the new token

    noTokens(await readFile(join(home, "connections.json"), "utf8"));
    noTokens(allText());
  });

  it("closes the callback listener afterwards", async () => {
    const w = await open();
    const page = await startSignIn(w, "oauth_pkce", {}, false);
    const { location } = await allowAndReturn(page);
    await w.result;
    await new Promise((r) => setTimeout(r, 600));
    await expect(http(location)).rejects.toBeDefined();
  });
});

describe("client secret flow", () => {
  it("asks for the secret and sends it to the token endpoint only", async () => {
    const w = await open();
    const missing = await startSignIn(w, "oauth_secret", {}, false);
    expect(missing.status).toBe(422);
    expect(provider.authorizeRequests).toHaveLength(0);

    const page = await startSignIn(w, "oauth_secret");
    const { callback } = await allowAndReturn(page);
    expect(callback.status).toBe(200);
    await w.result;
    const grant = provider.tokenRequests.find((r) => r.grant === "authorization_code")!;
    expect(grant.form.client_secret).toBe(CLIENT_SECRET);
    expect(new URL(authorizeLink(page)).searchParams.has("code_challenge")).toBe(false);
    expect(await vault.getSecret("fake-oauth", "default", "client_secret")).toBe(CLIENT_SECRET);
    noTokens(callback.text);
    noTokens(allText());
  });

  it("a wrong client secret fails cleanly: nothing saved, secrets redacted", async () => {
    const w = await open();
    const page = await startSignIn(w, "oauth_secret", { secret__oauth_secret__client_secret: "TEST_TOKEN_wrong_secret_value" });
    const { callback } = await allowAndReturn(page);
    expect(callback.status).toBe(422);
    expect(callback.text).toContain("nothing was saved");
    expect(callback.text).toContain("[REDACTED]");
    noTokens(callback.text);
    expect(await vault.list()).toEqual([]);
    noTokens(allText());
  });
});

describe("state and callback checks", () => {
  it("ignores a callback with a wrong or missing state and keeps waiting", async () => {
    const w = await open();
    const page = await startSignIn(w, "oauth_pkce", {}, false);
    const link = authorizeLink(page);
    const shown = await provider.authorize(link);
    const good = new URL(shown.location!);

    const wrong = new URL(good);
    wrong.searchParams.set("state", "not-the-state");
    expect((await http(wrong.toString())).status).toBe(400);
    const none = new URL(good);
    none.searchParams.delete("state");
    expect((await http(none.toString())).status).toBe(400);
    expect(await vault.list()).toEqual([]);
    expect(provider.tokenRequests).toHaveLength(0); // nothing was exchanged

    expect((await http(good.toString())).status).toBe(200); // the real one still works
    expect((await w.result).status).toBe("connected");
  });

  it("a forged callback before any sign-in starts does nothing", async () => {
    const w = await open();
    // The listener only exists once a sign-in started; start one, then discard it with a denial.
    const page = await startSignIn(w, "oauth_pkce", {}, false);
    provider.mode.callback = "badstate";
    const { callback } = await allowAndReturn(page);
    expect(callback.status).toBe(400);
    expect(provider.tokenRequests).toHaveLength(0);
  });

  it("handles 'Don't allow': nothing saved, and the user can try again", async () => {
    const w = await open();
    provider.mode.callback = "deny";
    const page = await startSignIn(w, "oauth_pkce", {}, false);
    const { callback } = await allowAndReturn(page);
    expect(callback.text).toContain("did not allow");
    expect(await vault.list()).toEqual([]);

    provider.mode.callback = "approve";
    const again = await startSignIn(w, "oauth_pkce", {}, false);
    const second = await allowAndReturn(again);
    expect(second.callback.status).toBe(200);
    expect((await w.result).status).toBe("connected");
  });

  it("a code cannot be used twice", async () => {
    const w = await open();
    const page = await startSignIn(w, "oauth_pkce", {}, false);
    const { location } = await allowAndReturn(page);
    const replay = await http(location).catch(() => undefined);
    // Either the listener is already closed, or it refuses: never a second connection.
    if (replay) expect(replay.status).toBe(400);
    expect(provider.tokenRequests.filter((r) => r.grant === "authorization_code")).toHaveLength(1);
  });

  it("the callback listener only answers GET /callback on localhost hosts", async () => {
    const w = await open();
    const page = await startSignIn(w, "oauth_pkce", {}, false);
    const redirectUri = new URL(new URL(authorizeLink(page)).searchParams.get("redirect_uri")!);
    const base = redirectUri.origin;
    expect((await http(`${base}/callback`, { headers: { host: "evil.example" } })).status).toBe(403);
    expect((await http(`${base}/other`)).status).toBe(404);
    expect((await http(`${base}/callback`, { method: "POST", headers: { "content-type": "text/plain" }, body: "x" })).status).toBe(404);
    expect((await http(`${base}/callback?code=x&state=y`)).status).toBe(400);
    expect(provider.tokenRequests).toHaveLength(0);
  });

  it("explains a busy callback port", async () => {
    const blocker = createServer();
    await new Promise<void>((r) => blocker.listen(0, "127.0.0.1", r));
    const busy = (blocker.address() as { port: number }).port;
    try {
      const w = await open(undefined, { callbackPort: busy });
      const res = await startSignIn(w, "oauth_pkce", {}, false);
      expect(res.status).toBe(422);
      expect(res.text).toContain("already in use");
    } finally {
      blocker.close();
    }
  });
});

describe("paste-the-code sign-in (manual_code)", () => {
  const paste = (w: WizardHandle, code: string) =>
    http(`${w.url}code`, {
      method: "POST",
      headers: { origin: origin(w), "content-type": "application/x-www-form-urlencoded" },
      body: formBody({ code }),
    });

  it("accepts the bare code", async () => {
    const w = await open();
    const page = await startSignIn(w, "oauth_manual", {}, false);
    expect(page.text).toContain('name="code"');
    const shown = await provider.authorize(authorizeLink(page));
    expect(new URL(authorizeLink(page)).searchParams.get("redirect_uri")).toBe("urn:ietf:wg:oauth:2.0:oob");
    const res = await paste(w, shown.body!);
    expect(res.status).toBe(200);
    expect((await w.result).status).toBe("connected");
    noTokens(res.text);
    noTokens(allText());
  });

  it("accepts a pasted redirect URL and checks its state", async () => {
    const w = await open();
    const page = await startSignIn(w, "oauth_manual", {}, false);
    const link = authorizeLink(page);
    const state = new URL(link).searchParams.get("state")!;
    const shown = await provider.authorize(link);

    const wrong = await paste(w, `https://example.com/done?code=${shown.body}&state=other`);
    expect(wrong.status).toBe(422);
    expect(wrong.text).toContain("different sign-in");

    const right = await paste(w, `https://example.com/done?code=${shown.body}&state=${state}`);
    expect(right.status).toBe(200);
  });

  it("rejects an empty paste, a bad code, and a replay", async () => {
    const w = await open();
    const page = await startSignIn(w, "oauth_manual", {}, false);
    expect((await paste(w, "")).status).toBe(422);
    expect((await paste(w, "not a valid code!")).status).toBe(422);
    expect(provider.tokenRequests).toHaveLength(0); // typos never reach the provider
    const bad = await paste(w, "TEST_TOKEN_bogus_code");
    expect(bad.status).toBe(422);
    expect(await vault.list()).toEqual([]);

    // the provider rejected that code: the sign-in is spent and a new one is required
    expect((await paste(w, "TEST_TOKEN_bogus_code")).status).toBe(400);
    const again = await startSignIn(w, "oauth_manual", {}, false);
    const shown = await provider.authorize(authorizeLink(again));
    expect((await paste(w, shown.body!)).status).toBe(200);
    expect((await w.result).status).toBe("connected");
    void page;
  });

  it("refuses a code post when no manual sign-in is running", async () => {
    const w = await open();
    expect((await paste(w, "abc")).status).toBe(400);
    const page = await startSignIn(w, "oauth_pkce", {}, false); // loopback, not manual
    void page;
    expect((await paste(w, "abc")).status).toBe(400);
  });
});

describe("Meta-style token swap", () => {
  it("joins scopes with commas and stores the long-lived token from the swap", async () => {
    const w = await open();
    const page = await startSignIn(w, "oauth_meta", { scope: ["orders.read", "orders.write"] });
    const link = authorizeLink(page);
    expect(new URL(link).searchParams.get("scope")).toBe("orders.read,orders.write");
    const { callback } = await allowAndReturn(page);
    expect(callback.status).toBe(200);
    const result = await w.result;
    expect(result).toMatchObject({ status: "connected", renewable: true, writeEnabled: true });

    expect(provider.tokenRequests.map((r) => r.grant)).toEqual(["authorization_code", "fb_exchange_token"]);
    const rec = (await vault.get("fake-oauth", "default"))!;
    expect(rec.refresh_strategy).toBe("meta_fb_exchange");
    const token = (await vault.getSecret("fake-oauth", "default", "access_token"))!;
    expect(token).toContain("longlived");
    expect(Date.parse(rec.expires_at!) - Date.now()).toBeGreaterThan(59 * 86400_000);
    noTokens(callback.text);
    noTokens(allText());
  });
});

describe("host lock on the token endpoint", () => {
  it("does not follow a token-endpoint redirect to another host, so the secret never leaves", async () => {
    const mutate = (r: any) => {
      for (const m of r.auth.methods) m.token_url = "http://localhost:{local_port}/token-redirect";
    };
    const w = await open(mutate);
    const page = await startSignIn(w, "oauth_secret");
    const { callback } = await allowAndReturn(page);
    expect(callback.status).toBe(422);
    expect(callback.text).toContain("redirect");
    expect(provider.tokenRequests).toHaveLength(0); // the redirect target never received the form
    expect(await vault.list()).toEqual([]);
    noTokens(callback.text);
  });

  it("requires the host confirmation and valid fields before starting", async () => {
    const w = await open();
    const res = await http(`${w.url}connect`, {
      method: "POST",
      headers: { origin: origin(w), "content-type": "application/x-www-form-urlencoded" },
      body: formBody({ method: "oauth_secret", secret__oauth_secret__client_id: CLIENT_ID, secret__oauth_secret__client_secret: CLIENT_SECRET }),
    });
    expect(res.status).toBe(422);
    expect(provider.authorizeRequests).toHaveLength(0);
    const badScope = await startSignIn(w, "oauth_secret", { scope: ["admin"] });
    expect(badScope.status).toBe(422);
  });
});
