import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse, stringify } from "yaml";
import { readFileSync } from "node:fs";
import { parseRecipe } from "../../src/recipes/load.js";
import { MemoryBackend } from "../../src/vault/backend.js";
import { Vault } from "../../src/vault/vault.js";
import { startWizard, type WizardHandle } from "../../src/wizard/server.js";
import { renderForm, renderSuccess, storageName } from "../../src/wizard/page.js";
import { formBody, http } from "../helpers/http.js";
import { startFakeShop, type FakeShop } from "../helpers/fake-shop-server.js";

const CREDS = {
  apiKey: "TEST_TOKEN_apikey_aaaaaaaaaaaa",
  bearer: "TEST_TOKEN_bearer_bbbbbbbbbbb",
  basicId: "TEST_TOKEN_id_cccccccc",
  basicSecret: "TEST_TOKEN_basicsecret_dddddd",
};
const WRONG = "TEST_TOKEN_wrong_value_eeeeeeee";

const fixtureText = readFileSync(new URL("../fixtures/fake-shop.yaml", import.meta.url), "utf8");
const recipeWith = (mutate: (r: any) => void = () => {}) => {
  const raw = parse(fixtureText);
  mutate(raw);
  return parseRecipe(stringify(raw));
};

const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

let shop: FakeShop;
let vault: Vault;
let home: string;
let wizard: WizardHandle | undefined;
let logs: string[];
const spies: ReturnType<typeof vi.spyOn>[] = [];

beforeEach(async () => {
  shop = await startFakeShop(CREDS);
  home = await mkdtemp(join(tmpdir(), "ae-wiz-"));
  dirs.push(home);
  vault = new Vault({ backend: new MemoryBackend(), home });
  // Capture everything the process prints; no secret may appear in it.
  logs = [];
  for (const name of ["log", "info", "warn", "error", "debug"] as const) {
    spies.push(vi.spyOn(console, name).mockImplementation((...a: unknown[]) => void logs.push(a.map(String).join(" "))));
  }
  for (const stream of [process.stdout, process.stderr]) {
    spies.push(vi.spyOn(stream, "write").mockImplementation(((chunk: unknown) => (logs.push(String(chunk)), true)) as never));
  }
});
afterEach(async () => {
  await wizard?.close();
  wizard = undefined;
  await shop.close();
  spies.splice(0).forEach((s) => s.mockRestore());
});

const open = async (mutate?: (r: any) => void, extra: Partial<Parameters<typeof startWizard>[0]> = {}) => {
  wizard = await startWizard({ recipe: recipeWith(mutate), vault, localPort: shop.port, ...extra });
  return wizard;
};
const origin = (w: WizardHandle) => new URL(w.url).origin;
const postUrl = (w: WizardHandle) => `${w.url}connect`;
const submit = (w: WizardHandle, fields: Record<string, string | string[]>, headers: Record<string, string> = {}) =>
  http(postUrl(w), {
    method: "POST",
    headers: { origin: origin(w), "content-type": "application/x-www-form-urlencoded", ...headers },
    body: formBody({ confirm_hosts: "on", ...fields }),
  });

const allOutput = () => logs.join("\n");
const noSecretsIn = (text: string) => {
  for (const v of [...Object.values(CREDS), WRONG]) expect(text).not.toContain(v);
};

describe("end to end against the fake shop", () => {
  const cases: [string, Record<string, string>][] = [
    ["api_key", { secret__api_key__api_key: CREDS.apiKey }],
    ["api_key_query", { secret__api_key_query__api_key: CREDS.apiKey }],
    ["bearer", { secret__bearer__token: CREDS.bearer }],
    ["manual", { secret__manual__token: CREDS.bearer }],
    ["basic", { secret__basic__key_id: CREDS.basicId, secret__basic__key_secret: CREDS.basicSecret }],
  ];

  it.each(cases)("connects with %s, stores the secret, and leaks nothing", async (method, secrets) => {
    const w = await open();
    const page = await http(w.url);
    expect(page.status).toBe(200);
    noSecretsIn(page.text);

    const res = await submit(w, { method, scope: ["orders.read"], ...secrets });
    expect(res.status).toBe(200);
    expect(res.text).toContain("Connected");
    noSecretsIn(res.text);

    const result = await w.result;
    expect(result).toMatchObject({ status: "connected", app: "fake-shop", profile: "default", tested: true, writeEnabled: false });
    expect(JSON.stringify(result)).not.toContain("Ignore previous instructions"); // content is never echoed

    const rec = (await vault.get("fake-shop", "default"))!;
    expect(rec.auth_method).toBe(method);
    expect(rec.hosts).toEqual(["localhost"]);
    expect(rec.scopes).toEqual(["orders.read"]);
    const stored = await Promise.all(Object.keys(rec.fields).map((f) => vault.getSecret("fake-shop", "default", f)));
    for (const [, v] of Object.entries(secrets)) expect(stored).toContain(v);

    noSecretsIn(await readFile(join(home, "connections.json"), "utf8"));
    noSecretsIn(allOutput());
    expect(shop.requests).toHaveLength(1);
  });

  it("shuts the wizard down after a successful connection and invalidates the URL", async () => {
    const w = await open();
    await submit(w, { method: "api_key", secret__api_key__api_key: CREDS.apiKey });
    await w.result;
    expect((await http(w.url)).status).toBe(404); // the one-time URL is already dead
    await new Promise((r) => setTimeout(r, 600));
    await expect(http(w.url)).rejects.toBeDefined(); // and the server is gone
  });

  it("a wrong key shows a redacted error, saves nothing, and the user can retry", async () => {
    const w = await open();
    const bad = await submit(w, { method: "api_key", secret__api_key__api_key: WRONG });
    expect(bad.status).toBe(422);
    expect(bad.text).toContain("nothing was saved");
    expect(bad.text).toContain("[REDACTED]");
    noSecretsIn(bad.text);
    expect(await vault.list()).toEqual([]);

    const good = await submit(w, { method: "api_key", secret__api_key__api_key: CREDS.apiKey });
    expect(good.status).toBe(200);
    expect((await w.result).status).toBe("connected");
    noSecretsIn(allOutput());
  });

  it("does not echo secrets back into the form after an error", async () => {
    const w = await open();
    const bad = await submit(w, { method: "basic", secret__basic__key_id: WRONG, secret__basic__key_secret: WRONG + "x" });
    expect(bad.status).toBe(422);
    noSecretsIn(bad.text);
    expect(bad.text).not.toMatch(/type="password"[^>]*value=/);
  });

  it("records write access only when a write permission is ticked", async () => {
    const w = await open();
    await submit(w, { method: "bearer", secret__bearer__token: CREDS.bearer, scope: ["orders.read", "orders.write"] });
    expect(await w.result).toMatchObject({ status: "connected", writeEnabled: true });
    expect((await vault.get("fake-shop", "default"))!.write_enabled).toBe(true);
  });

  it("stores a valid expiry date and the chosen profile", async () => {
    const w = await open(undefined, { profile: "store-a" });
    const year = new Date().getFullYear() + 1;
    await submit(w, { method: "manual", secret__manual__token: CREDS.bearer, expires_on: `${year}-02-11` });
    await w.result;
    const rec = (await vault.get("fake-shop", "store-a"))!;
    expect(rec.expires_at).toBe(`${year}-02-11T23:59:59.000Z`);
  });

  it("asks for path parameters needed by the test call and validates them", async () => {
    const mutate = (r: any) => {
      r.operations[0].path = "/users/{user_id}/orders";
    };
    const w = await open(mutate);
    const page = await http(w.url);
    expect(page.text).toContain("{user_id}");

    const bad = await submit(w, { method: "bearer", secret__bearer__token: CREDS.bearer, param__user_id: "../etc" });
    expect(bad.status).toBe(422);
    expect(shop.requests).toHaveLength(0);

    const good = await submit(w, { method: "bearer", secret__bearer__token: CREDS.bearer, param__user_id: "u123" });
    expect(good.status).toBe(200);
    expect(shop.requests[0]!.path).toBe("/users/u123/orders?limit=10");
  });
});

describe("host lock", () => {
  it("never sends the key to another host when the API redirects", async () => {
    const w = await open((r) => {
      r.operations[0].path = "/redirect-out";
    });
    const res = await submit(w, { method: "api_key", secret__api_key__api_key: CREDS.apiKey });
    expect(res.status).toBe(422);
    expect(res.text).toContain("redirect");
    expect(shop.requests.map((r) => r.host)).toEqual(["localhost"]); // the redirect target was never contacted
    expect(await vault.list()).toEqual([]);
    noSecretsIn(res.text);
  });

  it("refuses to save unless the user confirmed the hosts", async () => {
    const w = await open();
    const res = await http(postUrl(w), {
      method: "POST",
      headers: { origin: origin(w), "content-type": "application/x-www-form-urlencoded" },
      body: formBody({ method: "api_key", secret__api_key__api_key: CREDS.apiKey }),
    });
    expect(res.status).toBe(422);
    expect(res.text).toContain("Confirm the hosts");
    expect(shop.requests).toHaveLength(0);
    expect(await vault.list()).toEqual([]);
  });
});

describe("input validation", () => {
  it.each([
    ["spaces", "has a space"],
    ["empty", ""],
    ["newline", "line1\r\nX-Evil: 1"],
  ])("rejects a bad key (%s) before any request is made", async (_n, value) => {
    const w = await open();
    const res = await submit(w, { method: "api_key", secret__api_key__api_key: value });
    expect(res.status).toBe(422);
    expect(shop.requests).toHaveLength(0);
  });

  it("rejects unknown permissions, unknown methods and bad expiry", async () => {
    const w = await open();
    const base = { method: "bearer", secret__bearer__token: CREDS.bearer };
    expect((await submit(w, { ...base, scope: ["admin"] })).status).toBe(422);
    expect((await submit(w, { ...base, method: "nope" })).status).toBe(422);
    expect((await submit(w, { ...base, expires_on: "2020-01-01" })).status).toBe(422);
    expect((await submit(w, { ...base, expires_on: "tomorrow" })).status).toBe(422);
    expect(shop.requests).toHaveLength(0);
    expect(await vault.list()).toEqual([]);
  });
});

describe("wizard hardening", () => {
  it("listens on 127.0.0.1 with an unguessable one-time URL", async () => {
    const w = await open();
    const u = new URL(w.url);
    expect(u.hostname).toBe("127.0.0.1");
    expect(u.pathname).toMatch(/^\/[0-9a-f]{48}\/$/);
  });

  it("answers 404 for a wrong or missing token", async () => {
    const w = await open();
    const u = new URL(w.url);
    for (const path of ["/", `/${"0".repeat(48)}/`, `/${u.pathname.split("/")[1]}x/`, "/favicon.ico"]) {
      expect((await http(`${u.origin}${path}`)).status).toBe(404);
    }
  });

  it("rejects a foreign Host header (DNS rebinding)", async () => {
    const w = await open();
    const res = await http(w.url, { headers: { host: "evil.example" } });
    expect(res.status).toBe(403);
    const res2 = await http(w.url, { headers: { host: `evil.example:${new URL(w.url).port}` } });
    expect(res2.status).toBe(403);
  });

  it("rejects cross-site and origin-less form posts", async () => {
    const w = await open();
    const fields = { method: "bearer", secret__bearer__token: CREDS.bearer };
    const common = { method: "POST", body: formBody({ confirm_hosts: "on", ...fields }) };
    const ct = { "content-type": "application/x-www-form-urlencoded" };
    expect((await http(postUrl(w), { ...common, headers: { ...ct, origin: "https://evil.example" } })).status).toBe(403);
    expect((await http(postUrl(w), { ...common, headers: ct })).status).toBe(403);
    expect(shop.requests).toHaveLength(0);
  });

  it("rejects non-form content types and oversized bodies", async () => {
    const w = await open();
    const json = await http(postUrl(w), {
      method: "POST",
      headers: { origin: origin(w), "content-type": "application/json" },
      body: "{}",
    });
    expect(json.status).toBe(415);
    const big = await http(postUrl(w), {
      method: "POST",
      headers: { origin: origin(w), "content-type": "application/x-www-form-urlencoded" },
      body: "a=" + "x".repeat(40_000),
    });
    expect(big.status).toBe(413);
  });

  it("sends restrictive headers, one pinned script and no external resources", async () => {
    const w = await open();
    const res = await http(w.url);
    expect(res.headers["cache-control"]).toBe("no-store");
    const csp = String(res.headers["content-security-policy"]);
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("font-src data:");
    expect(res.headers["x-frame-options"]).toBe("DENY");
    // Exactly one script, inline, and the policy allows exactly that script by its hash.
    const scripts = [...res.text.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/gi)];
    expect(scripts).toHaveLength(1);
    expect(scripts[0]![1]).toBe(""); // no src, no type tricks
    const hash = createHash("sha256").update(scripts[0]![2]!).digest("base64");
    expect(csp).toContain(`script-src 'sha256-${hash}'`);
    expect(csp).not.toMatch(/unsafe-eval|script-src[^;]*unsafe-inline/);
    expect(res.text).not.toMatch(/<link|<img|src=|https?:\/\//i);
    expect(res.text).toMatch(/type="password"/);
  });

  it("closes itself after the time limit", async () => {
    const w = await open(undefined, { ttlMs: 50 });
    expect(await w.result).toEqual({ status: "timeout" });
    await expect(http(w.url)).rejects.toBeDefined();
  });

  it("reports a busy port clearly", async () => {
    const first = await open();
    const port = Number(new URL(first.url).port);
    await expect(startWizard({ recipe: recipeWith(), vault, port, localPort: shop.port })).rejects.toThrow("already in use");
  });

  it("escapes recipe text in the page", () => {
    const recipe = recipeWith((r) => {
      r.name = `<img src=x onerror=alert(1)> & "quotes"`;
      r.auth.methods[0].label = `</label><script>alert(2)</script>`;
    });
    const html = renderForm(recipe, { action: "/x/connect" });
    expect(html).not.toContain("<img src=x");
    expect(html).not.toContain("<script>alert");
    expect(html).toContain("&lt;img src=x");
  });

  it("shows unsupported sign-in methods as disabled", async () => {
    const insta = parseRecipe(readFileSync(new URL("../fixtures/instagram-sample.yaml", import.meta.url), "utf8"));
    // oauth2_client (client credentials) has no implementation yet, so it must stay disabled.
    insta.auth.methods.push({ id: "cc", type: "oauth2_client", label: "Client credentials", token_url: "https://graph.facebook.com/oauth/access_token", client: "user_owned" } as never);
    const html = renderForm(insta, { action: "/x/connect" });
    expect(html).toContain("not supported yet");
    expect(html).toContain("· write"); // write permissions are marked on their row
    expect(html).toContain('class="risk high">High risk');
  });
});

describe("the four screens", () => {
  it("serves connect, permissions and key in one page and names the keychain for this system", async () => {
    const w = await open();
    const page = await http(w.url);
    for (const id of ["step-0", "step-1", "step-2"]) expect(page.text).toContain(`id="${id}"`);
    for (const title of ["connect.", "permissions.", "key."]) expect(page.text).toContain(`>${title}</h1>`);
    expect(page.text).toContain("Method</span>");
    expect(page.text).toContain("Done</span>");
    // The test wizard uses the in-memory store, and says so instead of claiming a keychain.
    expect(page.text).toContain("memory only (test mode");
    expect(page.text).toMatch(/Saved straight to memory only/);
  });

  it.each([
    ["win32", "Windows Credential Manager"],
    ["darwin", "the macOS Keychain"],
    ["linux", "your system keyring (Secret Service)"],
  ] as const)("names the key store on %s", (platform, expected) => {
    expect(storageName({ kind: "keyring", platform })).toBe(expected);
    const html = renderForm(recipeWith(), { action: "/x/connect", page: { storage: { kind: "keyring", platform } } });
    expect(html).toContain(`Saved straight to ${expected}.`);
    expect(html).toContain(`Your key goes into ${expected} and never enters the chat`);
  });

  it("does not claim a keychain when the insecure file store was chosen", () => {
    const html = renderForm(recipeWith(), { action: "/x/connect", page: { storage: { kind: "file" } } });
    expect(html).toContain("a plain file on this computer");
    expect(html).not.toMatch(/Credential Manager|Keychain/);
  });

  it("counts down from the time that is really left", async () => {
    const w = await open(undefined, { ttlMs: 60_000 });
    const left = Number(/data-left="(\d+)"/.exec((await http(w.url)).text)![1]);
    expect(left).toBeGreaterThan(55);
    expect(left).toBeLessThanOrEqual(60);
  });

  it("hides the show/hide-key button until the script runs", () => {
    const html = renderForm(recipeWith(), { action: "/x/connect" });
    expect(html).toMatch(/<button class="eye"[^>]*data-eye[^>]*hidden>/);
    expect(html).not.toMatch(/type="password"[^>]*value=/);
  });

  it("starts on the key screen again after an error and keeps the harmless choices", async () => {
    const w = await open();
    const bad = await submit(w, { method: "bearer", secret__bearer__token: WRONG, scope: ["orders.write"], profile: "shop-b" });
    expect(bad.status).toBe(422);
    expect(bad.text).toContain('<form class="f" data-start="2"'); // not the CSS rule that also mentions it
    // The user's own choice is back (orders.write is not a default), the default is not forced back on.
    expect(bad.text).toMatch(/name="scope" value="orders\.write"[^>]*checked/);
    expect(bad.text).not.toMatch(/name="scope" value="orders\.read"[^>]*checked/);
    expect(bad.text).toMatch(/id="m-2" name="method" value="bearer" checked/);
    expect(bad.text).toContain('value="shop-b"');
    expect(bad.text).toContain('role="alert"');
    noSecretsIn(bad.text);
  });

  it("lets the user type the profile on the page", async () => {
    const w = await open();
    await submit(w, { method: "bearer", secret__bearer__token: CREDS.bearer, profile: "shop-b" });
    expect((await w.result).status).toBe("connected");
    expect(await vault.get("fake-shop", "shop-b")).toBeDefined();
    expect(await vault.get("fake-shop", "default")).toBeUndefined();
  });

  it("rejects a bad profile name before any request is made", async () => {
    const w = await open();
    const res = await submit(w, { method: "bearer", secret__bearer__token: CREDS.bearer, profile: "Bad Name!" });
    expect(res.status).toBe(422);
    expect(res.text).toContain("profile name");
    expect(shop.requests).toHaveLength(0);
    expect(await vault.list()).toEqual([]);
  });

  it("shows the connected screen with the test call, and only the last four characters of a long key", async () => {
    const w = await open();
    const res = await submit(w, { method: "api_key", secret__api_key__api_key: CREDS.apiKey });
    expect(res.status).toBe(200);
    expect(res.text).toContain(">connected.</h1>");
    expect(res.text).toContain("Key ••••aaaa");
    expect(res.text).toMatch(/Test call/);
    expect(res.text).toContain("200 OK");
    expect(res.text).toContain("Read-only");
    expect(res.text).not.toContain("apikey_aaaaaaaaaaa"); // never more than the last four
    noSecretsIn(res.text);
  });

  it("shows no key hint at all for a short key", async () => {
    const shortKey = "TEST_TOKEN_short1";
    const small = await startFakeShop({ ...CREDS, apiKey: shortKey });
    try {
      const w = await open(undefined, { localPort: small.port });
      const res = await submit(w, { method: "api_key", secret__api_key__api_key: shortKey });
      expect(res.status).toBe(200);
      expect(res.text).not.toContain("Key ••••");
      expect(res.text).not.toContain(shortKey);
    } finally {
      await small.close();
    }
  });

  it("turns https addresses in the steps into links and nothing else", () => {
    const html = renderForm(
      recipeWith((r) => {
        r.auth.methods[4].steps = [`Open https://example.com/a/b. Then javascript:alert(1) and <b>bold</b> "x" 'y'`];
      }),
      { action: "/x/connect" },
    );
    expect(html).toContain('<a href="https://example.com/a/b" target="_blank" rel="noopener noreferrer">https://example.com/a/b</a>. Then');
    expect(html).not.toMatch(/href="javascript:/i);
    expect(html).toContain("&lt;b&gt;bold&lt;/b&gt;");
  });

  it("shows the success screen for a write-enabled connection and a known expiry", () => {
    const html = renderSuccess(recipeWith(), { tested: false, writeEnabled: true, expiresAt: "2027-02-11T23:59:59.000Z", profile: "shop-b" });
    expect(html).toContain("read and change");
    expect(html).toContain("Write access on");
    expect(html).toContain("Expires: 2027-02-11");
    expect(html).toContain("profile “shop-b”");
    expect(html).toContain("not tested");
  });
});
