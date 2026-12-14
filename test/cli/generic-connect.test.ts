import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli, type CliIO } from "../../src/cli.js";
import { createGatewayServer } from "../../src/gateway/server.js";
import { FileCatalog } from "../../src/recipes/catalog.js";
import { MemoryBackend } from "../../src/vault/backend.js";
import { Vault } from "../../src/vault/vault.js";
import { startWizard } from "../../src/wizard/server.js";
import { startFakeApi, type FakeApi } from "../helpers/fake-api-server.js";
import { formBody, http } from "../helpers/http.js";

const TOKEN = "TEST_TOKEN_generic_bearer_ccccccc";

const doc = (port: number, extra = "") => `
openapi: 3.0.3
info: { title: "Fake Items API", version: "1.0" }
servers:
  - url: http://localhost:${port}/v1
components:
  securitySchemes:
    bearer_auth: { type: http, scheme: bearer }
security:
  - bearer_auth: []
paths:
  /items:
    get:
      operationId: listItems
      summary: List the items
      parameters:
        - { name: cursor, in: query, schema: { type: string } }
      responses: { "200": { description: ok } }
  /items/{item_id}:
    get:
      operationId: getItem
      summary: Get one item
      parameters:
        - { name: item_id, in: path, required: true, schema: { type: string } }
      responses: { "200": { description: ok } }
  /remove:
    post:
      operationId: removeItem
      summary: Remove an item
      responses: { "200": { description: ok } }
${extra}`;

const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

let api: FakeApi;
let vault: Vault;
let home: string;
let bundled: string;
let catalog: FileCatalog;
let out: string[];
let err: string[];
let client: Client | undefined;

beforeEach(async () => {
  api = await startFakeApi(TOKEN);
  home = await mkdtemp(join(tmpdir(), "ae-generic-"));
  bundled = join(home, "bundled");
  await mkdir(bundled);
  dirs.push(home);
  vault = new Vault({ backend: new MemoryBackend(), home });
  catalog = new FileCatalog(home, bundled);
  out = [];
  err = [];
});
afterEach(async () => {
  await client?.close();
  client = undefined;
  await api.close();
});

function io(docText: string, fill: ((url: string) => Promise<void>) | null, extra: Partial<CliIO> = {}): CliIO {
  return {
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    interactive: false,
    confirm: async () => true,
    openUrl: async (url) => void (fill && setTimeout(() => void fill(url), 20)),
    openVault: async () => vault,
    loadRecipe: async () => {
      throw new Error("not used");
    },
    startWizard,
    loadText: async () => docText,
    saveRecipe: (app, yaml) => catalog.saveUserRecipe(app, yaml),
    ...extra,
  };
}
const submit = (fields: Record<string, string>) => async (url: string) => {
  const u = new URL(url);
  await http(`${url}connect`, {
    method: "POST",
    headers: { origin: u.origin, "content-type": "application/x-www-form-urlencoded" },
    body: formBody({ confirm_hosts: "on", ...fields }),
  });
};
const text = () => [...out, ...err].join("\n");
const args = (...more: string[]) => ["connect", "_generic-openapi", "--openapi", "fake.yaml", "--local-port", String(api.port), "--profile", "main", ...more];

describe("ae connect _generic-openapi", () => {
  it("connects a fake API from its OpenAPI file, then search -> describe -> call works through the gateway", async () => {
    const code = await runCli(args(), io(doc(api.port), submit({ method: "bearer_auth", secret__bearer_auth__token: TOKEN })));
    expect(text()).toContain("OpenAPI description: Fake Items API");
    expect(text()).toContain("2 read operation(s), 1 write operation(s)");
    expect(code).toBe(0);
    expect(text()).toContain("Saved the generated recipe");
    expect(text()).toContain("The test call worked");
    expect(text()).not.toContain(TOKEN);
    expect(await readdir(join(home, "recipes"))).toEqual(["fake-items-api.yaml"]);
    expect(await readFile(join(home, "recipes", "fake-items-api.yaml"), "utf8")).not.toContain(TOKEN);

    const [a, b] = InMemoryTransport.createLinkedPair();
    await createGatewayServer({ getVault: async () => vault, catalog, localPort: api.port }).connect(b);
    client = new Client({ name: "t", version: "0" });
    await client.connect(a);
    const run = async (name: string, a: Record<string, unknown>) => {
      const r = await client!.callTool({ name, arguments: a });
      const raw = (r.content as { text: string }[])[0]!.text;
      return { isError: r.isError, raw, body: r.isError ? null : JSON.parse(raw) };
    };

    const list = await run("ae_list_connections", {});
    expect(list.body.connections[0]).toMatchObject({ app: "fake-items-api", profile: "main", write_enabled: false });
    expect(JSON.stringify(list.body)).not.toContain(TOKEN);

    const found = await run("ae_search_operations", { app: "fake-items-api", query: "get one item" });
    expect(found.body.operations[0].id).toBe("get_item");
    const removeHit = (await run("ae_search_operations", { app: "fake-items-api", query: "remove" })).body.operations[0];
    expect(removeHit).toMatchObject({ id: "remove_item", write: true });

    const described = await run("ae_describe_operation", { app: "fake-items-api", operation_id: "get_item" });
    expect(described.body.write).toBe(false);
    expect(described.body.example.arguments.params).toEqual({ item_id: "<item_id>" });

    const got = await run("ae_call", { app: "fake-items-api", operation_id: "get_item", params: { item_id: "7" } });
    expect(got.isError).toBeUndefined();
    expect(got.body.data.id).toBe("7");

    const write = await run("ae_call", { app: "fake-items-api", operation_id: "remove_item" });
    expect(write.isError).toBe(true);
    expect(write.raw).toContain("ae_call_write");
    expect(api.requests.some((r) => r.url.includes("remove"))).toBe(false);
  });

  it("needs --openapi and says so", async () => {
    const code = await runCli(["connect", "_generic-openapi"], io(doc(api.port), null));
    expect(code).toBe(2);
    expect(text()).toContain("--openapi");
  });

  it("rejects --openapi on a normal app", async () => {
    const code = await runCli(["connect", "fake-shop", "--openapi", "x"], io(doc(api.port), null));
    expect(code).toBe(2);
  });

  it("requires --server when the description lists several servers (no local port)", async () => {
    const multi = doc(api.port).replace(`servers:\n  - url: http://localhost:${api.port}/v1`, "servers:\n  - url: https://a.example.com\n  - url: https://b.example.com");
    const code = await runCli(["connect", "_generic-openapi", "--openapi", "x.yaml"], io(multi, null));
    expect(code).toBe(2);
    expect(text()).toContain("--server");
    expect(text()).toContain("https://a.example.com");
  });

  it("refuses http servers and bad descriptions without starting the setup page", async () => {
    let started = false;
    const spy = async (o: Parameters<typeof startWizard>[0]) => {
      started = true;
      return startWizard(o);
    };
    const httpDoc = doc(api.port).replace(`http://localhost:${api.port}/v1`, "http://api.example.com");
    expect(await runCli(["connect", "_generic-openapi", "--openapi", "x.yaml"], io(httpDoc, null, { startWizard: spy }))).toBe(2);
    expect(text()).toContain("https");
    out.length = err.length = 0;
    expect(await runCli(["connect", "_generic-openapi", "--openapi", "x.yaml"], io("swagger: '2.0'\ninfo: {title: x, version: '1'}", null, { startWizard: spy }))).toBe(2);
    expect(text()).toMatch(/OpenAPI 3|Swagger/i);
    expect(started).toBe(false);
  });

  it("does not take over a bundled recipe id and removes the connection it just made", async () => {
    await writeFile(join(bundled, "fake-items-api.yaml"), "id: fake-items-api\n");
    const code = await runCli(args(), io(doc(api.port), submit({ method: "bearer_auth", secret__bearer_auth__token: TOKEN })));
    expect(code).toBe(1);
    expect(text()).toContain("connection was removed");
    expect(await vault.list()).toEqual([]);
    expect(await vault.getSecret("fake-items-api", "main", "token")).toBeNull();
  });

  it("uses --app-id for the recipe name", async () => {
    const code = await runCli(args("--app-id", "my-items"), io(doc(api.port), submit({ method: "bearer_auth", secret__bearer_auth__token: TOKEN })));
    expect(code).toBe(0);
    expect(await readdir(join(home, "recipes"))).toEqual(["my-items.yaml"]);
  });
});
