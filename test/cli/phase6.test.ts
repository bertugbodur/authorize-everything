import { mkdtemp, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { runCli, type CliIO } from "../../src/cli.js";
import type { AlternativesResult } from "../../src/discovery/registry.js";
import { parseRecipe } from "../../src/recipes/load.js";
import type { Catalog } from "../../src/recipes/catalog.js";
import { MemoryBackend } from "../../src/vault/backend.js";
import { Vault } from "../../src/vault/vault.js";

const TOKEN = "TEST_TOKEN_phase6_cli_eeeeeeeeee";
const recipe = parseRecipe(readFileSync(new URL("../fixtures/fake-api.yaml", import.meta.url), "utf8"));
const REVOKE = "https://example.com/revoke";
const NOW = new Date("2026-12-13T12:00:00Z");
const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

let vault: Vault;
let out: string[];
let err: string[];
let opened: string[];
let asked: string[];
let answer: boolean;
let wizardStarted: number;
let alternatives: AlternativesResult;
let altCalls: number;

function makeIO(over: Partial<CliIO> = {}): CliIO {
  return {
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    interactive: true,
    confirm: async (q) => (asked.push(q), answer),
    openUrl: async (u) => void opened.push(u),
    openVault: async () => vault,
    loadRecipe: async () => ({ ...recipe, type: "remote" }) as never,
    startWizard: async () => {
      wizardStarted++;
      return { url: "http://127.0.0.1:1/x", result: Promise.resolve({ status: "closed" }), close: async () => {} } as never;
    },
    listRecipes: async () => [{ id: "fake-api", source: "bundled", recipe: { ...recipe, revoke_url: REVOKE } }],
    findAlternatives: async () => (altCalls++, alternatives),
    catalog: { get: async () => recipe } as Catalog,
    now: () => NOW,
    ...over,
  };
}
const all = () => [...out, ...err].join("\n");

beforeEach(async () => {
  const home = await mkdtemp(join(tmpdir(), "ae-p6-"));
  dirs.push(home);
  vault = new Vault({ backend: new MemoryBackend(), home, now: () => NOW });
  out = [];
  err = [];
  opened = [];
  asked = [];
  answer = true;
  wizardStarted = 0;
  altCalls = 0;
  alternatives = { alternatives: [], notes: [] };
});

describe("ae connect: official connector check", () => {
  const found: AlternativesResult = { alternatives: [{ source: "MCP Registry", name: "io.example/fake", url: "https://mcp.example.com/x" }], notes: [] };

  it("goes straight on when nothing is found", async () => {
    expect(await runCli(["connect", "fake-api", "--no-browser", "--local-port", "1"], makeIO())).toBe(1); // wizard closed
    expect(wizardStarted).toBe(1);
    expect(asked).toEqual([]);
  });

  it("shows hints as unverified and asks before continuing", async () => {
    alternatives = found;
    await runCli(["connect", "fake-api", "--no-browser", "--local-port", "1"], makeIO());
    expect(all()).toContain("io.example/fake");
    expect(all()).toContain("unverified");
    expect(all()).toContain("https://claude.ai/directory");
    expect(asked).toHaveLength(1);
    expect(wizardStarted).toBe(1);
  });

  it("stops without opening the setup page when the user says no", async () => {
    alternatives = found;
    answer = false;
    expect(await runCli(["connect", "fake-api", "--local-port", "1"], makeIO())).toBe(1);
    expect(wizardStarted).toBe(0);
    expect(all()).toContain("Nothing was saved");
  });

  it("does not guess when it cannot ask: non-interactive without --yes stops", async () => {
    alternatives = found;
    expect(await runCli(["connect", "fake-api", "--local-port", "1"], makeIO({ interactive: false }))).toBe(1);
    expect(wizardStarted).toBe(0);
    await runCli(["connect", "fake-api", "--local-port", "1", "--yes"], makeIO({ interactive: false }));
    expect(wizardStarted).toBe(1);
  });

  it("can be skipped, and a failing check only adds a note", async () => {
    alternatives = found;
    await runCli(["connect", "fake-api", "--local-port", "1", "--skip-registry-check"], makeIO());
    expect(altCalls).toBe(0);
    expect(wizardStarted).toBe(1);
    wizardStarted = 0;
    await runCli(["connect", "fake-api", "--local-port", "1"], makeIO({ findAlternatives: async () => Promise.reject(new Error("offline")) }));
    expect(all()).toContain("check failed");
    expect(wizardStarted).toBe(1);
  });
});

describe("ae audit", () => {
  const seed = (usage?: boolean) =>
    vault.saveConnection({ app: "fake-api", profile: "main", authMethod: "bearer", authType: "bearer", hosts: ["localhost"], scopes: ["items.read", "items.write"], writeEnabled: true, revokeUrl: REVOKE, secrets: { token: TOKEN } }).then(async () => {
      if (usage) await vault.recordUse("fake-api", "main", "list_items");
    });

  it("says so when nothing is connected", async () => {
    expect(await runCli(["audit"], makeIO())).toBe(0);
    expect(all()).toContain("Nothing to audit");
  });

  it("lists advice, opens the provider page but changes nothing", async () => {
    await seed(true);
    const before = JSON.stringify(await vault.list());
    expect(await runCli(["audit"], makeIO())).toBe(0);
    expect(all()).toContain("items.write");
    expect(all()).toContain("Consider revoking");
    expect(opened).toEqual([REVOKE]);
    expect(JSON.stringify(await vault.list())).toBe(before);
    expect(all()).not.toContain(TOKEN);
  });

  it("does not open a browser with --no-browser or when not interactive", async () => {
    await seed(true);
    await runCli(["audit", "--no-browser"], makeIO());
    await runCli(["audit"], makeIO({ interactive: false }));
    expect(opened).toEqual([]);
  });

  it("prints JSON and checks --days", async () => {
    await seed(true);
    expect(await runCli(["audit", "--json", "--days", "7"], makeIO())).toBe(0);
    const j = JSON.parse(out.join("\n"));
    expect(j.window_days).toBe(7);
    expect(j.connections[0].unused_write_scopes).toEqual(["items.write"]);
    out = [];
    expect(await runCli(["audit", "--days", "0"], makeIO())).toBe(1);
    expect(await runCli(["audit", "--days", "abc"], makeIO())).toBe(1);
  });
});

describe("ae doctor", () => {
  it("passes on a healthy setup and exits 0", async () => {
    await vault.saveConnection({ app: "fake-api", profile: "main", authMethod: "bearer", authType: "bearer", hosts: ["localhost"], scopes: ["items.read"], secrets: { token: TOKEN } });
    expect(await runCli(["doctor"], makeIO())).toBe(0);
    expect(all()).toContain("fake-api:main");
    expect(all()).not.toContain(TOKEN);
  });

  it("exits 1 and says what is wrong", async () => {
    await vault.saveConnection({ app: "fake-api", profile: "main", authMethod: "bearer", authType: "bearer", hosts: ["localhost"], scopes: ["items.read"], expiresAt: new Date(NOW.getTime() - 86_400_000), secrets: { token: TOKEN } });
    expect(await runCli(["doctor"], makeIO())).toBe(1);
    expect(all()).toContain("[FAIL]");
    expect(all()).toContain("Problems found");
  });

  it("prints JSON", async () => {
    expect(await runCli(["doctor", "--json"], makeIO())).toBe(0);
    expect(JSON.parse(out.join("\n")).ok).toBe(true);
  });
});
