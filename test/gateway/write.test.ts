import { mkdtemp, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { CallError, runRead, runWrite, type CallDeps } from "../../src/gateway/call.js";
import { ResponseCache } from "../../src/gateway/response.js";
import { RateLimiter } from "../../src/policy/rate-limit.js";
import { parseRecipe } from "../../src/recipes/load.js";
import type { Catalog } from "../../src/recipes/catalog.js";
import { VaultError } from "../../src/vault/names.js";
import { MemoryBackend } from "../../src/vault/backend.js";
import { Vault } from "../../src/vault/vault.js";
import { startFakeApi, type FakeApi } from "../helpers/fake-api-server.js";

const TOKEN = "TEST_TOKEN_write_bearer_bbbbbbbbbb";
const recipe = parseRecipe(readFileSync(new URL("../fixtures/fake-api.yaml", import.meta.url), "utf8"));
const catalog: Catalog = {
  async get(app) {
    if (app !== recipe.id) throw new VaultError("not_found", "no recipe");
    return recipe;
  },
};
const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

let api: FakeApi;
let vault: Vault;
let deps: CallDeps;
let slept: number[];

async function connectFake(opts: { writeEnabled?: boolean; scopes?: string[]; hosts?: string[] } = {}) {
  await vault.saveConnection({
    app: "fake-api",
    profile: "main",
    authMethod: "bearer",
    authType: "bearer",
    hosts: opts.hosts ?? ["localhost"],
    scopes: opts.scopes ?? ["items.read", "items.write"],
    writeEnabled: opts.writeEnabled ?? true,
    secrets: { token: TOKEN },
  });
}

beforeEach(async () => {
  api = await startFakeApi(TOKEN);
  const home = await mkdtemp(join(tmpdir(), "ae-write-"));
  dirs.push(home);
  vault = new Vault({ backend: new MemoryBackend(), home });
  slept = [];
  deps = { vault, catalog, cache: new ResponseCache(), localPort: api.port, sleep: async (ms) => void slept.push(ms) };
  await connectFake();
});
afterEach(() => api.close());

const write = (op: string, extra: Record<string, unknown> = {}) =>
  runWrite(deps, { app: "fake-api", operation_id: op, confirm_summary: "Remove item 7 from the test list", ...extra } as never) as Promise<Record<string, unknown>>;
const rejects = async (p: Promise<unknown>) => (await p.then(() => null, (e: Error) => e))!;

describe("runWrite", () => {
  it("sends the change with the key and says what changed", async () => {
    const res = await write("remove_scoped", { body: { id: "7" } });
    expect(res).toMatchObject({ ok: true, write: true, status: 200, next_cursor: null });
    expect(res.changed).toBe("Remove item 7 from the test list");
    const seen = api.requests.at(-1)!;
    expect(seen.method).toBe("POST");
    expect(seen.url).toBe("/v1/remove");
    expect(JSON.parse(seen.body)).toEqual({ id: "7" });
    expect(seen.headers.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("records the use", async () => {
    await write("remove_scoped");
    const rec = await vault.get("fake-api", "main");
    expect(rec!.usage.remove_scoped?.count).toBe(1);
  });

  it("refuses an operation that only reads, and ae_call refuses writes", async () => {
    const err = await rejects(write("list_items"));
    expect(err).toBeInstanceOf(CallError);
    expect(err.message).toContain("ae_call");
    const err2 = await rejects(runRead(deps, { app: "fake-api", operation_id: "remove_scoped" }));
    expect(err2.message).toContain("ae_call_write");
    expect(api.requests.length).toBe(0);
  });

  it("refuses when write access was not switched on at connect time", async () => {
    await connectFake({ writeEnabled: false });
    const err = await rejects(write("remove_scoped"));
    expect(err.message).toContain("Write access is off");
    expect(err.message).toContain("ae connect fake-api");
    expect(api.requests.length).toBe(0);
  });

  it("refuses when the needed permission was not granted", async () => {
    await connectFake({ scopes: ["items.read"] });
    const err = await rejects(write("remove_scoped"));
    expect(err.message).toContain("items.write");
    expect(api.requests.length).toBe(0);
  });

  it("needs a real summary of the change", async () => {
    for (const s of ["", "   "]) {
      const err = await rejects(runWrite(deps, { app: "fake-api", operation_id: "remove_scoped", confirm_summary: s }));
      expect(err.message).toContain("confirm_summary");
    }
    const err = await rejects(runWrite(deps, { app: "fake-api", operation_id: "remove_scoped" } as never));
    expect(err).toBeTruthy();
    expect(api.requests.length).toBe(0);
  });

  it("rejects bodies that carry credentials, are not objects, or are too big", async () => {
    for (const body of [{ access_token: "x" }, { nested: { client_secret: "x" } }, { a: [{ api_key: "x" }] }]) {
      const err = await rejects(write("remove_scoped", { body }));
      expect(err.message, JSON.stringify(body)).toContain("not allowed");
    }
    expect((await rejects(write("remove_scoped", { body: ["x"] }))).message).toContain("object");
    expect((await rejects(write("remove_scoped", { body: { text: "x".repeat(25_000) } }))).message).toContain("too large");
    expect(api.requests.length).toBe(0);
  });

  it("never retries a failed write and says the change may have happened", async () => {
    const err500 = await rejects(write("remove_500", { body: { id: "1" } }));
    expect(err500.message).toContain("may or may not have been applied");
    expect(api.requests.filter((r) => r.url === "/v1/remove-500")).toHaveLength(1);

    const err429 = await rejects(write("remove_429"));
    expect(err429).toBeTruthy();
    expect(api.requests.filter((r) => r.url === "/v1/remove-429")).toHaveLength(1);
    expect(slept).toEqual([]);
  });

  it("keeps the host lock: a recipe whose hosts changed gets no key", async () => {
    await connectFake({ hosts: ["elsewhere.example"] });
    const err = await rejects(write("remove_scoped"));
    expect(err.message).toContain("changed since you connected");
    expect(api.requests.length).toBe(0);
  });

  it("shares the rate limiter with reads", async () => {
    const limiter = new RateLimiter();
    deps.limiter = limiter;
    limiter.blockFor("fake-api:main", 600_000);
    const err = await rejects(write("remove_scoped"));
    expect(err.message).toMatch(/limit|Nothing was sent/);
    expect(api.requests.length).toBe(0);
  });

  it("does not leak the key when the API reflects it", async () => {
    const res = await write("remove_scoped", { body: { note: "ok" } });
    expect(JSON.stringify(res)).not.toContain(TOKEN);
  });
});
