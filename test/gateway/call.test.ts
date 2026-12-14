import { mkdtemp, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { CallError, runRead, splitParams, type CallDeps } from "../../src/gateway/call.js";
import { ResponseCache, UNTRUSTED_NOTICE } from "../../src/gateway/response.js";
import { parseRecipe } from "../../src/recipes/load.js";
import type { Catalog } from "../../src/recipes/catalog.js";
import { VaultError } from "../../src/vault/names.js";
import { MemoryBackend } from "../../src/vault/backend.js";
import { Vault } from "../../src/vault/vault.js";
import { startFakeApi, type FakeApi } from "../helpers/fake-api-server.js";

const TOKEN = "TEST_TOKEN_call_bearer_aaaaaaaaaa";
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

async function connectFake(hosts = ["localhost"], expiresAt: Date | null = null) {
  await vault.saveConnection({ app: "fake-api", profile: "main", authMethod: "bearer", authType: "bearer", hosts, scopes: ["items.read"], expiresAt, secrets: { token: TOKEN } });
}

beforeEach(async () => {
  api = await startFakeApi(TOKEN);
  const home = await mkdtemp(join(tmpdir(), "ae-call-"));
  dirs.push(home);
  vault = new Vault({ backend: new MemoryBackend(), home });
  slept = [];
  deps = { vault, catalog, cache: new ResponseCache(), localPort: api.port, sleep: async (ms) => void slept.push(ms) };
  await connectFake();
});
afterEach(() => api.close());

type Res = { ok: boolean; app: string; profile: string; operation_id: string; status: number; truncated: boolean; notice?: string; next_cursor: string | null; data: unknown };
const call = (op: string, extra: Partial<Parameters<typeof runRead>[1]> = {}) =>
  runRead(deps, { app: "fake-api", operation_id: op, ...extra }) as Promise<unknown> as Promise<Res>;
const rejects = async (p: Promise<unknown>) => (await p.then(() => null, (e: Error) => e))!;

describe("runRead basics", () => {
  it("calls an operation with the saved key and returns an envelope", async () => {
    const res = await call("get_item", { params: { item_id: "42" } });
    expect(res).toMatchObject({ ok: true, app: "fake-api", profile: "main", operation_id: "get_item", status: 200, truncated: false, next_cursor: null });
    expect((res.data as { id: string }).id).toBe("42");
    expect(api.requests.at(-1)!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(api.requests.at(-1)!.url).toBe("/v1/items/42");
  });

  it("wraps untrusted fields and adds a notice", async () => {
    const res = await call("get_item", { params: { item_id: "1" } });
    expect((res.data as { description: unknown }).description).toEqual({ untrusted_text: "hello" });
    expect(res.notice).toBe(UNTRUSTED_NOTICE);
  });

  it("projects only the asked fields", async () => {
    const res = await call("get_item", { params: { item_id: "1" }, fields: ["name"] });
    expect(res.data).toEqual({ name: "Item 1" });
    expect(res.notice).toBeUndefined();
  });

  it("refuses write operations", async () => {
    const err = await rejects(call("remove_item"));
    expect(err).toBeInstanceOf(CallError);
    expect(err.message).toContain("ae_call_write");
    expect(api.requests.length).toBe(0);
  });

  it("explains an unknown operation and an unknown app", async () => {
    expect((await rejects(call("nope"))).message).toContain("ae_search_operations");
    expect((await rejects(runRead(deps, { app: "ghost", operation_id: "x" }))).message).toContain("no recipe");
  });

  it("says how to connect when the app is not connected", async () => {
    await vault.disconnect("fake-api", "main");
    expect((await rejects(call("list_items"))).message).toContain("ae connect fake-api");
  });

  it("records use in the metadata", async () => {
    await call("list_items");
    const rec = await vault.get("fake-api", "main");
    expect(rec!.last_used_at).toBeTruthy();
  });
});

describe("parameters", () => {
  it("refuses credential-like parameters and never sends them", async () => {
    for (const name of ["access_token", "Authorization", "client_secret", "api_key"]) {
      const err = await rejects(call("list_items", { params: { [name]: "x" } }));
      expect(err.message, name).toContain("not allowed");
    }
    expect(api.requests.length).toBe(0);
  });

  it("requires path parameters and rejects traversal in them", async () => {
    expect((await rejects(call("get_item"))).message).toContain("item_id");
    expect((await rejects(call("get_item", { params: { item_id: "../admin" } }))).message).toContain("invalid");
    expect((await rejects(call("get_item", { params: { item_id: "a/b" } }))).message).toContain("invalid");
    expect(api.requests.length).toBe(0);
  });

  it("rejects objects as parameter values and bad names", async () => {
    expect((await rejects(call("list_items", { params: { limit: { a: 1 } } }))).message).toContain("must be text");
    expect((await rejects(call("list_items", { params: { "a b&c": "1" } }))).message).toContain("not allowed");
  });

  it("joins arrays with commas", () => {
    const op = recipe.operations.find((o) => o.id === "list_items")!;
    expect(splitParams(op, { ids: ["a", "b"] }).query).toEqual({ ids: "a,b" });
  });

  it("rejects undeclared query parameters when the operation declares its parameters", async () => {
    const err = await rejects(call("get_item", { params: { item_id: "1", sneaky: "1" } }));
    expect(err.message).toContain("unknown parameter");
  });
});

describe("pagination", () => {
  it("follows a cursor API across pages", async () => {
    const first = await call("list_items");
    expect((first.data as { data: unknown[] }).data).toHaveLength(3);
    expect(first.next_cursor).toBeTruthy();
    const second = await call("list_items", { page_cursor: first.next_cursor! });
    expect((second.data as { data: { id: string }[] }).data[0]!.id).toBe("i3");
    const third = await call("list_items", { page_cursor: second.next_cursor! });
    expect((third.data as { data: { id: string }[] }).data[0]!.id).toBe("i6");
    expect(third.next_cursor).toBeNull();
  });

  it("follows offset paging", async () => {
    const first = await call("list_offset");
    expect((first.data as { results: unknown[] }).results).toHaveLength(2);
    const second = await call("list_offset", { page_cursor: first.next_cursor! });
    expect((second.data as { results: { id: string }[] }).results.map((r) => r.id)).toEqual(["o2", "o3"]);
    const third = await call("list_offset", { page_cursor: second.next_cursor! });
    expect((third.data as { results: unknown[] }).results).toHaveLength(1);
    expect(third.next_cursor).toBeNull();
  });

  it("follows a Link header but only takes the query, never the URL, and drops credentials", async () => {
    const first = await call("list_linked");
    expect(first.next_cursor).toBeTruthy();
    const second = await call("list_linked", { page_cursor: first.next_cursor! });
    expect((second.data as { rows: { id: string }[] }).rows[0]!.id).toBe("l2");
    // The request went to our own host, never to other.example, and carried no access_token.
    for (const r of api.requests) expect(r.url).not.toContain("access_token");
    expect(api.requests.every((r) => r.headers.host?.startsWith("localhost") || r.headers.host?.startsWith("127.0.0.1"))).toBe(true);
  });

  it("drops a Link query value that looks like the key, so the cursor never carries it", async () => {
    const first = await call("list_linked", { params: { leak: "1" } });
    expect(first.next_cursor).toBeTruthy();
    const decoded = Buffer.from(first.next_cursor!.slice(4), "base64url").toString("utf8");
    expect(decoded).not.toContain(TOKEN);
    expect(decoded).not.toContain("sig");
  });

  it("rejects a cursor from another operation, a tampered one, and garbage", async () => {
    const first = await call("list_items");
    expect((await rejects(call("list_offset", { page_cursor: first.next_cursor! }))).message).toContain("different call");
    expect((await rejects(call("list_items", { page_cursor: "api.!!!" }))).message).toMatch(/cursor/i);
    expect((await rejects(call("list_items", { page_cursor: "hello" }))).message).toMatch(/cursor/i);
  });
});

describe("size limits", () => {
  it("cuts a big list and serves the rest through next_cursor", async () => {
    deps.maxChars = 6000;
    const seen = new Set<string>();
    let cursor: string | null = null;
    let pages = 0;
    do {
      const res = await call("list_big", { page_cursor: cursor ?? undefined });
      expect(JSON.stringify(res).length).toBeLessThanOrEqual(6000);
      for (const item of (res.data as { data: { id: string }[] }).data) seen.add(item.id);
      cursor = res.next_cursor;
      if (cursor) expect(res.truncated).toBe(true);
      pages++;
    } while (cursor && pages < 100);
    expect(seen.size).toBe(200);
    expect(pages).toBeGreaterThan(2);
  });

  it("keeps one huge object under the budget and says it was cut", async () => {
    deps.maxChars = 5000;
    const res = await call("huge_object");
    expect(JSON.stringify(res).length).toBeLessThanOrEqual(5000);
    expect(res.truncated).toBe(true);
  });

  it("reports an expired memory cursor clearly", async () => {
    deps.maxChars = 3000;
    const first = await call("list_big");
    deps.cache = new ResponseCache();
    expect((await rejects(call("list_big", { page_cursor: first.next_cursor! }))).message).toContain("expired");
  });

  it("does not let a memory cursor be used for another connection's call", async () => {
    deps.maxChars = 3000;
    const first = await call("list_big");
    expect((await rejects(call("list_items", { page_cursor: first.next_cursor! }))).message).toContain("different call");
  });
});

describe("failures", () => {
  it("retries a 429 using Retry-After, then succeeds", async () => {
    const res = await call("flaky");
    expect(res.data).toEqual({ ok: true });
    expect(api.flakyFailures.count).toBe(2);
    expect(slept).toEqual([1000, 1000]);
  });

  it("gives up after the retries and says so", async () => {
    const err = await rejects(call("always_500"));
    expect(err.message).toContain("gave up");
    expect(api.requests.filter((r) => r.url.includes("always-500")).length).toBe(4);
  });

  it("gives a reconnect hint on 401 and never leaks the key", async () => {
    await vault.disconnect("fake-api", "main");
    await vault.saveConnection({ app: "fake-api", profile: "main", authMethod: "bearer", authType: "bearer", hosts: ["localhost"], scopes: [], secrets: { token: "TEST_TOKEN_wrong_zzzzzzzzzzzzzz" } });
    const err = await rejects(call("list_items"));
    expect(err.message).toContain("ae connect fake-api");
    expect(err.message).not.toContain("TEST_TOKEN_wrong");
  });

  it("redacts the key when the API reflects it in a successful answer", async () => {
    const res = await call("echo_token");
    expect(JSON.stringify(res)).not.toContain(TOKEN);
  });

  it("refuses when the recipe host is not one the user confirmed", async () => {
    await vault.disconnect("fake-api", "main");
    await connectFake(["other.example"]);
    const err = await rejects(call("list_items"));
    expect(err.message).toContain("hosts");
    expect(api.requests.length).toBe(0);
  });

  it("refuses an expired connection that cannot renew", async () => {
    await vault.disconnect("fake-api", "main");
    await connectFake(["localhost"], new Date(Date.now() - 60_000));
    const err = await rejects(call("list_items"));
    expect(err.message).toContain("expired");
    expect(api.requests.length).toBe(0);
  });

  it("asks for a profile when there are several", async () => {
    await vault.saveConnection({ app: "fake-api", profile: "second", authMethod: "bearer", authType: "bearer", hosts: ["localhost"], scopes: [], secrets: { token: TOKEN } });
    expect((await rejects(call("list_items"))).message).toMatch(/profile/i);
    const res = await call("list_items", { profile: "second" });
    expect(res.profile).toBe("second");
  });
});
