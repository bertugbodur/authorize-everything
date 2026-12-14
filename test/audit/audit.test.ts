import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { auditConnection } from "../../src/audit.js";
import { parseRecipe } from "../../src/recipes/load.js";
import type { ConnectionRecord } from "../../src/vault/store.js";

const recipe = parseRecipe(readFileSync(new URL("../fixtures/fake-api.yaml", import.meta.url), "utf8"));
const NOW = new Date("2026-12-13T12:00:00Z");
const days = (n: number) => new Date(NOW.getTime() - n * 86_400_000).toISOString();

function rec(over: Partial<ConnectionRecord> = {}): ConnectionRecord {
  return {
    app: "fake-api", profile: "main", auth_method: "bearer", auth_type: "bearer", hosts: ["localhost"],
    scopes: ["items.read", "items.write"], write_enabled: true, fields: {}, usage: {}, expires_at: null, last_used_at: null,
    ...over,
  } as unknown as ConnectionRecord;
}

describe("auditConnection", () => {
  it("flags an unused write permission and idle write access", () => {
    const e = auditConnection(rec({ usage: { list_items: { count: 5, last_at: days(2) } } }), recipe, NOW);
    expect(e.used_scopes).toEqual([]);
    expect(e.unused_write_scopes).toEqual(["items.write"]);
    const text = e.findings.map((f) => f.text).join("\n");
    expect(text).toContain("items.write");
    expect(text).toContain("Write access is switched on");
  });

  it("counts a recent write call as use", () => {
    const e = auditConnection(rec({ usage: { remove_scoped: { count: 1, last_at: days(3) } } }), recipe, NOW);
    expect(e.used_scopes).toEqual(["items.write"]);
    expect(e.unused_write_scopes).toEqual([]);
    expect(e.findings.map((f) => f.text).join("\n")).not.toContain("Write access is switched on");
    expect(e.operations_used[0]).toMatchObject({ id: "remove_scoped", write: true });
  });

  it("ignores calls older than the window", () => {
    const e = auditConnection(rec({ usage: { remove_scoped: { count: 9, last_at: days(45) } } }), recipe, NOW, 30);
    expect(e.operations_used).toEqual([]);
    expect(e.unused_write_scopes).toEqual(["items.write"]);
    expect(e.findings.map((f) => f.text).join("\n")).toContain("Nothing was called");
    expect(auditConnection(rec({ usage: { remove_scoped: { count: 9, last_at: days(45) } } }), recipe, NOW, 90).operations_used).toHaveLength(1);
  });

  it("copes with a missing recipe without guessing", () => {
    const e = auditConnection(rec(), undefined, NOW);
    expect(e.recipe_found).toBe(false);
    expect(e.unused_write_scopes).toEqual([]);
    expect(e.findings.map((f) => f.text).join("\n")).toContain("not found");
  });

  it("does not warn about write access that is off", () => {
    const e = auditConnection(rec({ write_enabled: false, scopes: ["items.read"], usage: { list_items: { count: 1, last_at: days(1) } } }), recipe, NOW);
    expect(e.findings.filter((f) => f.level === "advice")).toEqual([]);
  });
});
