import { mkdtemp, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { runDoctor, type Check } from "../../src/doctor.js";
import { parseRecipe } from "../../src/recipes/load.js";
import type { Catalog } from "../../src/recipes/catalog.js";
import { accountName, VaultError } from "../../src/vault/names.js";
import { MemoryBackend } from "../../src/vault/backend.js";
import { Vault, VaultUnavailableError } from "../../src/vault/vault.js";
import { startFakeApi, type FakeApi } from "../helpers/fake-api-server.js";

const TOKEN = "TEST_TOKEN_doctor_bearer_cccccccc";
const recipe = parseRecipe(readFileSync(new URL("../fixtures/fake-api.yaml", import.meta.url), "utf8"));
const catalog: Catalog = {
  async get(app) {
    if (app !== recipe.id) throw new VaultError("not_found", "no recipe");
    return recipe;
  },
};
const NOW = new Date("2026-12-13T12:00:00Z");
const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

let api: FakeApi;
let vault: Vault;
beforeEach(async () => {
  api = await startFakeApi(TOKEN);
  const home = await mkdtemp(join(tmpdir(), "ae-doc-"));
  dirs.push(home);
  vault = new Vault({ backend: new MemoryBackend(), home, now: () => NOW });
});
afterEach(() => api.close());

const save = (over: Record<string, unknown> = {}) =>
  vault.saveConnection({ app: "fake-api", profile: "main", authMethod: "bearer", authType: "bearer", hosts: ["localhost"], scopes: ["items.read"], secrets: { token: TOKEN }, ...over } as never);
const doctor = (over: Record<string, unknown> = {}) =>
  runDoctor({
    openVault: async () => vault,
    listRecipes: async () => [{ id: "fake-api", source: "bundled" as const, recipe }],
    catalog,
    online: false,
    now: NOW,
    localPort: api.port,
    ...over,
  });
const find = (checks: Check[], scope: string) => checks.find((c) => c.scope === scope)!;

describe("ae doctor", () => {
  it("is quiet and fine when nothing is connected", async () => {
    const checks = await doctor();
    expect(find(checks, "recipe fake-api").level).toBe("ok");
    expect(find(checks, "connections").level).toBe("ok");
    expect(checks.some((c) => c.level === "fail")).toBe(false);
  });

  it("warns about a plain-file or memory keychain and fails when there is none", async () => {
    expect(find(await doctor(), "keychain").level).toBe("warn");
    const checks = await doctor({ openVault: async () => Promise.reject(new VaultUnavailableError(`no keychain (secret ${TOKEN})`)) });
    expect(find(checks, "keychain").level).toBe("fail");
    expect(JSON.stringify(checks)).not.toContain(TOKEN);
  });

  it("flags an old Node, broken recipes and stale recipes", async () => {
    for (const old of ["18.19.0", "20.19.0", "22.18.9", "22.0.0"]) expect(find(await doctor({ nodeVersion: old }), "node").level, old).toBe("fail");
    for (const fine of ["22.19.0", "22.20.1", "24.0.0", "v26.1.0"]) expect(find(await doctor({ nodeVersion: fine }), "node").level, fine).toBe("ok");
    expect(find(await doctor({ nodeVersion: "20.19.0" }), "node").message).toContain("22.19");
    const stale = { ...recipe, checked_at: "2025-01-05", api_version: "v20.0" };
    const checks = await doctor({
      listRecipes: async () => [
        { id: "fake-api", source: "bundled" as const, recipe: stale },
        { id: "broken", source: "user" as const, error: "bad hosts" },
      ],
    });
    expect(find(checks, "recipe fake-api").level).toBe("warn");
    expect(find(checks, "recipe fake-api").message).toContain("re-verify the API version v20.0");
    expect(find(checks, "recipe broken").level).toBe("fail");
  });

  it("does not warn about a recipe checked recently", async () => {
    const fresh = { ...recipe, checked_at: "2026-06-13" };
    const checks = await doctor({ listRecipes: async () => [{ id: "fake-api", source: "bundled" as const, recipe: fresh }] });
    expect(find(checks, "recipe fake-api").level).toBe("ok");
  });

  it("reports expiry, missing secrets, missing recipe and a changed host", async () => {
    await save({ expiresAt: new Date(NOW.getTime() + 3 * 86_400_000) });
    expect(find(await doctor(), "fake-api:main").level).toBe("warn");

    await save({ expiresAt: new Date(NOW.getTime() - 86_400_000) });
    expect(find(await doctor(), "fake-api:main").level).toBe("fail");

    await save();
    await vault.backend.delete(accountName("fake-api", "main", "token"));
    const missing = find(await doctor(), "fake-api:main");
    expect(missing.level).toBe("fail");
    expect(missing.message).toContain("missing");

    await save();
    expect(find(await doctor({ listRecipes: async () => [] }), "fake-api:main").message).toContain("recipe is missing");
    await save({ hosts: ["other.example"] });
    expect(find(await doctor(), "fake-api:main").message).toContain("did not confirm");
  });

  it("offline does not touch the network", async () => {
    await save();
    await doctor();
    expect(api.requests.length).toBe(0);
  });

  it("--online makes exactly one read-only test call and shows no key", async () => {
    await save();
    const checks = await doctor({ online: true });
    const c = find(checks, "fake-api:main");
    expect(c.level).toBe("ok");
    expect(c.message).toContain("test call list_items worked");
    expect(api.requests.map((r) => r.method)).toEqual(["GET"]);
    expect(JSON.stringify(checks)).not.toContain(TOKEN);
  });

  it("--online turns a rejected key into a failure with a redacted message", async () => {
    await save({ secrets: { token: "TEST_TOKEN_doctor_wrong_dddddddd" } });
    const c = find(await doctor({ online: true }), "fake-api:main");
    expect(c.level).toBe("fail");
    expect(c.message).toContain("online check failed");
    expect(c.message).not.toContain("TEST_TOKEN_doctor_wrong_dddddddd");
  });
});
