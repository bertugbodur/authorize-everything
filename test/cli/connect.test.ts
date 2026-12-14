import { mkdtemp, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli, type CliIO } from "../../src/cli.js";
import { parseRecipe } from "../../src/recipes/load.js";
import { MemoryBackend } from "../../src/vault/backend.js";
import { VaultError } from "../../src/vault/names.js";
import { Vault } from "../../src/vault/vault.js";
import { startWizard } from "../../src/wizard/server.js";
import { startFakeShop, type FakeShop } from "../helpers/fake-shop-server.js";
import { formBody, http } from "../helpers/http.js";

const CREDS = { apiKey: "TEST_TOKEN_cli_key_aaaaaaaaaa", bearer: "TEST_TOKEN_cli_bearer_bbbbbbb", basicId: "TEST_TOKEN_cli_id_cc", basicSecret: "TEST_TOKEN_cli_sec_dddddd" };
const recipe = parseRecipe(readFileSync(new URL("../fixtures/fake-shop.yaml", import.meta.url), "utf8"));

const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

let shop: FakeShop;
let vault: Vault;
let out: string[];
let err: string[];
beforeEach(async () => {
  shop = await startFakeShop(CREDS);
  const home = await mkdtemp(join(tmpdir(), "ae-cliconnect-"));
  dirs.push(home);
  vault = new Vault({ backend: new MemoryBackend(), home });
  out = [];
  err = [];
});
afterEach(() => shop.close());

/** A fake "browser": when the CLI opens the URL, it fills in and submits the page's form. */
function io(fillIn: ((url: string) => Promise<void>) | null, extra: Partial<CliIO> = {}): CliIO {
  return {
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    interactive: false,
    confirm: async () => true,
    openUrl: async (url) => void (fillIn && setTimeout(() => void fillIn(url), 20)),
    openVault: async () => vault,
    loadRecipe: async () => recipe,
    startWizard,
    ...extra,
  };
}
const submitForm = (fields: Record<string, string>) => async (url: string) => {
  const u = new URL(url);
  await http(`${url}connect`, {
    method: "POST",
    headers: { origin: u.origin, "content-type": "application/x-www-form-urlencoded" },
    body: formBody({ confirm_hosts: "on", scope: "orders.read", ...fields }),
  });
};
const text = () => [...out, ...err].join("\n");

describe("ae connect", () => {
  it("runs the whole flow and never prints the key", async () => {
    const code = await runCli(
      ["connect", "fake-shop", "--local-port", String(shop.port), "--profile", "main"],
      io(submitForm({ method: "bearer", secret__bearer__token: CREDS.bearer })),
    );
    expect(code).toBe(0);
    expect(text()).toContain("Connected: fake-shop:main");
    expect(text()).toContain("The test call worked");
    expect(text()).toContain("Write access: off");
    expect(text()).toMatch(/http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{48}\//);
    expect(text()).not.toContain(CREDS.bearer);
    expect(await vault.getSecret("fake-shop", "main", "token")).toBe(CREDS.bearer);
  });

  it("prints the URL and does not open a browser with --no-browser", async () => {
    let opened = false;
    const done = runCli(
      ["connect", "fake-shop", "--local-port", String(shop.port), "--no-browser"],
      io(null, { openUrl: async () => void (opened = true) }),
    );
    // Find the URL in the output, then submit by hand.
    let url: string | undefined;
    for (let i = 0; i < 100 && !url; i++) {
      url = out.find((l) => l.startsWith("http://127.0.0.1:"));
      if (!url) await new Promise((r) => setTimeout(r, 20));
    }
    await submitForm({ method: "api_key", secret__api_key__api_key: CREDS.apiKey })(url!);
    expect(await done).toBe(0);
    expect(opened).toBe(false);
  });

  it("refuses a recipe file without --untrusted-recipe, and warns loudly with it", async () => {
    expect(await runCli(["connect", "--recipe-file", "x.yaml"], io(null))).toBe(2);
    expect(err.join("\n")).toContain("--untrusted-recipe");

    out = [];
    err = [];
    const code = await runCli(
      ["connect", "--recipe-file", "x.yaml", "--untrusted-recipe", "--local-port", String(shop.port)],
      io(submitForm({ method: "bearer", secret__bearer__token: CREDS.bearer })),
    );
    expect(code).toBe(0);
    expect(out[0]).toContain("UNTRUSTED RECIPE");
    expect(text()).toContain("localhost");
  });

  it("needs --local-port for test recipes, and validates ports and profile names", async () => {
    expect(await runCli(["connect", "fake-shop"], io(null))).toBe(2);
    expect(await runCli(["connect", "fake-shop", "--local-port", "99999"], io(null))).toBe(1);
    expect(await runCli(["connect", "fake-shop", "--local-port", "1234", "--profile", "../x"], io(null))).toBe(1);
    expect(await runCli(["connect"], io(null))).toBe(2);
  });

  it("reports a recipe that does not exist", async () => {
    const code = await runCli(["connect", "nope"], io(null, { loadRecipe: async () => Promise.reject(new VaultError("not_found", 'there is no bundled recipe named "nope"')) }));
    expect(code).toBe(1);
    expect(err.join("\n")).toContain("no bundled recipe");
  });

  it("exits non-zero and saves nothing when the wizard times out", async () => {
    const code = await runCli(
      ["connect", "fake-shop", "--local-port", String(shop.port), "--no-browser"],
      io(null, { startWizard: (o) => startWizard({ ...o, ttlMs: 50 }) }),
    );
    expect(code).toBe(1);
    expect(err.join("\n")).toContain("Timed out");
    expect(await vault.list()).toEqual([]);
  });
});
