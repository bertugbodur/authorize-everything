import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createGatewayServer, TOOL_NAMES, type GatewayDeps } from "../../src/gateway/server.js";
import type { Catalog } from "../../src/recipes/catalog.js";
import { parseRecipe } from "../../src/recipes/load.js";
import { VaultError } from "../../src/vault/names.js";
import { MemoryBackend } from "../../src/vault/backend.js";
import { Vault } from "../../src/vault/vault.js";
import { startFakeApi, type FakeApi } from "../helpers/fake-api-server.js";

const TOKEN = "TEST_TOKEN_gateway_bearer_dddddddd";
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
let client: Client | undefined;

beforeEach(async () => {
  api = await startFakeApi(TOKEN);
  const home = await mkdtemp(join(tmpdir(), "ae-gw-"));
  dirs.push(home);
  vault = new Vault({ backend: new MemoryBackend(), home });
});
afterEach(async () => {
  await client?.close();
  client = undefined;
  await api.close();
});

async function connect(over: Partial<GatewayDeps> = {}) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createGatewayServer({ getVault: async () => vault, catalog, localPort: api.port, sleep: async () => {}, ...over }).connect(b);
  client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(a);
  return client;
}
async function run(c: Client, name: string, args: Record<string, unknown> = {}) {
  const res = await c.callTool({ name, arguments: args });
  const raw = (res.content as { text: string }[])[0]!.text;
  let body: any = null;
  if (!res.isError) body = JSON.parse(raw);
  return { isError: res.isError === true, raw, body };
}
const save = () =>
  vault.saveConnection({ app: "fake-api", profile: "main", authMethod: "bearer", authType: "bearer", hosts: ["localhost"], scopes: ["items.read"], secrets: { token: TOKEN } });

describe("gateway tools", () => {
  it("exposes exactly the six meta-tools", async () => {
    const c = await connect();
    const { tools } = await c.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...TOOL_NAMES].sort());
  });

  it("annotates read tools as read-only and the write tool as destructive", async () => {
    const c = await connect();
    const { tools } = await c.listTools();
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    for (const name of ["ae_list_connections", "ae_search_operations", "ae_describe_operation", "ae_call", "ae_connection_status"]) {
      expect(byName[name]!.annotations?.readOnlyHint, name).toBe(true);
      expect(byName[name]!.annotations?.destructiveHint, name).not.toBe(true);
    }
    expect(byName["ae_call_write"]!.annotations?.readOnlyHint).toBe(false);
    expect(byName["ae_call_write"]!.annotations?.destructiveHint).toBe(true);
  });

  it("lists nothing connected with a hint", async () => {
    const c = await connect();
    const r = await run(c, "ae_list_connections");
    expect(r.body.connections).toEqual([]);
    expect(r.body.hint).toContain("ae connect");
  });

  it("lists connections without any secret", async () => {
    await save();
    const c = await connect();
    const r = await run(c, "ae_list_connections");
    expect(r.body.connections[0]).toMatchObject({ app: "fake-api", profile: "main", write_enabled: false, expired: false });
    expect(r.raw).not.toContain(TOKEN);
    expect(r.raw).not.toContain(TOKEN.slice(-4));
  });

  it("searches, describes and calls", async () => {
    await save();
    const c = await connect();
    const s = await run(c, "ae_search_operations", { app: "fake-api", query: "offset rows" });
    expect(s.body.operations[0].id).toBe("list_offset");
    const d = await run(c, "ae_describe_operation", { app: "fake-api", operation_id: "get_item" });
    expect(d.body).toMatchObject({ method: "GET", write: false, path: "/v1/items/{item_id}" });
    const call = await run(c, "ae_call", { app: "fake-api", operation_id: "get_item", params: { item_id: "9" } });
    expect(call.body.data.id).toBe("9");
    expect(call.raw).not.toContain(TOKEN);
  });

  it("marks write operations in search and describe, and refuses them in ae_call", async () => {
    await save();
    const c = await connect();
    const s = await run(c, "ae_search_operations", { app: "fake-api", query: "remove" });
    expect(s.body.operations.find((o: any) => o.id === "remove_item").write).toBe(true);
    const d = await run(c, "ae_describe_operation", { app: "fake-api", operation_id: "remove_item" });
    expect(d.body.write).toBe(true);
    expect((await run(c, "ae_call", { app: "fake-api", operation_id: "remove_item" })).isError).toBe(true);
  });

  it("returns at most 15 search hits", async () => {
    // /\r?\n/ so the fixture also matches when Git checked it out with Windows line endings (CRLF).
    const fixture = readFileSync(new URL("../fixtures/fake-api.yaml", import.meta.url), "utf8");
    const extra = Array.from({ length: 30 }, (_, i) => `  - { id: widget_${i}, method: GET, path: /w${i}, summary_en: "Widget number ${i}" }\n`).join("");
    const withMany = fixture.replace(/operations:\r?\n/, (head) => head + extra);
    expect(withMany).not.toBe(fixture); // the insert point was found
    const many = parseRecipe(withMany);
    const c = await connect({ catalog: { get: async () => many } });
    const s = await run(c, "ae_search_operations", { app: "fake-api", query: "widget" });
    expect(s.body.operations).toHaveLength(15);
    expect(s.body.total_operations).toBe(many.operations.length);
  });

  it("ae_call_write changes nothing while write access is off", async () => {
    await save();
    const c = await connect();
    const r = await run(c, "ae_call_write", { app: "fake-api", operation_id: "remove_scoped", confirm_summary: "Remove item 1" });
    expect(r.isError).toBe(true);
    expect(r.raw).toContain("Write access is off");
    expect(api.requests.length).toBe(0);
  });

  it("ae_call_write sends the change once write access is on", async () => {
    await vault.saveConnection({ app: "fake-api", profile: "main", authMethod: "bearer", authType: "bearer", hosts: ["localhost"], scopes: ["items.read", "items.write"], writeEnabled: true, secrets: { token: TOKEN } });
    const c = await connect();
    const r = await run(c, "ae_call_write", { app: "fake-api", operation_id: "remove_scoped", body: { id: "1" }, confirm_summary: "Remove item 1" });
    expect(r.isError).toBe(false);
    expect(r.body).toMatchObject({ ok: true, write: true, changed: "Remove item 1" });
    expect(api.requests.filter((x) => x.method === "POST")).toHaveLength(1);
    expect(r.raw).not.toContain(TOKEN);
  });

  it("requires confirm_summary for writes", async () => {
    const c = await connect();
    const res = await c.callTool({ name: "ae_call_write", arguments: { app: "fake-api", operation_id: "remove_item" } });
    expect(res.isError).toBe(true);
  });

  it("reports connection status from saved dates, without a network call", async () => {
    await save();
    const c = await connect();
    const r = await run(c, "ae_connection_status", { app: "fake-api" });
    expect(r.body).toMatchObject({ app: "fake-api", profile: "main", token_valid: true, renewable: false, write_enabled: false });
    expect(api.requests.length).toBe(0);
    expect(r.raw).not.toContain(TOKEN);
  });

  it("gives a plain error when the app is not connected or unknown", async () => {
    const c = await connect();
    expect((await run(c, "ae_connection_status", { app: "fake-api" })).isError).toBe(true);
    const ghost = await run(c, "ae_search_operations", { app: "ghost", query: "x" });
    expect(ghost.isError).toBe(true);
    expect(ghost.raw).toContain("no recipe");
  });

  it("turns a locked or missing keychain into a clear tool error, not a crash", async () => {
    const c = await connect({
      getVault: async () => {
        throw new VaultError("unavailable", `The OS keychain is not available (secret ${TOKEN})`);
      },
    });
    const r = await run(c, "ae_list_connections");
    expect(r.isError).toBe(true);
    expect(r.raw).toContain("keychain");
    const again = await run(c, "ae_call", { app: "fake-api", operation_id: "list_items" });
    expect(again.isError).toBe(true);
  });

  it("redacts secrets in unexpected failures", async () => {
    await save();
    const c = await connect({ fetchImpl: (async () => { throw new Error(`boom with Bearer ${TOKEN}`); }) as never });
    const r = await run(c, "ae_call", { app: "fake-api", operation_id: "list_items" });
    expect(r.isError).toBe(true);
    expect(r.raw).not.toContain(TOKEN);
  });
});
