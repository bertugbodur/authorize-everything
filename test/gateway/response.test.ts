import { describe, expect, it } from "vitest";
import {
  apiCursor,
  clipStrings,
  CursorError,
  fitEntry,
  fitObject,
  findItems,
  memCursor,
  parseCursor,
  projectFields,
  ResponseCache,
  wrapUntrusted,
} from "../../src/gateway/response.js";

describe("projectFields", () => {
  it("keeps only listed fields, including dot paths, and maps arrays", () => {
    const data = [{ id: 1, name: "a", owner: { name: "o", secret: "s" } }, { id: 2, name: "b", owner: { name: "p", secret: "t" } }];
    expect(projectFields(data, ["id", "owner.name"])).toEqual([{ id: 1, owner: { name: "o" } }, { id: 2, owner: { name: "p" } }]);
  });
  it("ignores missing fields", () => {
    expect(projectFields({ a: 1 }, ["b"])).toEqual({});
  });
  it("does not walk prototype keys", () => {
    const out = projectFields({ a: 1 }, ["__proto__.polluted", "constructor.prototype.x"]) as object;
    expect(Object.keys(out)).toEqual([]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe("wrapUntrusted", () => {
  it("wraps strings under listed keys, case-insensitively, also inside arrays", () => {
    const { value, wrapped } = wrapUntrusted({ Description: "hi", tags: 1, comments: ["a", "b"], nested: [{ note: "n" }] }, new Set(["description", "comments", "note"]));
    expect(value).toEqual({ Description: { untrusted_text: "hi" }, tags: 1, comments: [{ untrusted_text: "a" }, { untrusted_text: "b" }], nested: [{ note: { untrusted_text: "n" } }] });
    expect(wrapped).toBe(4);
  });
  it("leaves other fields alone", () => {
    expect(wrapUntrusted({ name: "x" }, new Set(["note"])).value).toEqual({ name: "x" });
  });
});

describe("findItems", () => {
  it("finds a top-level array, the largest array, or one nested a level down", () => {
    expect(findItems([1, 2])!.path).toEqual([]);
    expect(findItems({ small: [1], data: [1, 2, 3] })!.path).toEqual(["data"]);
    expect(findItems({ result: { rows: [1, 2] } })!.path).toEqual(["result", "rows"]);
    expect(findItems({ a: 1 })).toBeNull();
  });
});

describe("cursors", () => {
  it("round-trips memory and API cursors", () => {
    expect(parseCursor(memCursor("abcdef12", 12))).toEqual({ kind: "mem", id: "abcdef12", offset: 12 });
    const c = parseCursor(apiCursor({ app: "x", op: "y", pp: { id: "1" }, q: { page: "2" } }));
    expect(c).toMatchObject({ kind: "api", app: "x", op: "y", pp: { id: "1" }, q: { page: "2" } });
  });
  it("rejects garbage and tampered cursors", () => {
    for (const bad of ["", "x", "mem.", "mem.a.b", "api.", "api.@@@", `api.${Buffer.from("[1]").toString("base64url")}`, `api.${Buffer.from('{"a":1}').toString("base64url")}`]) {
      expect(() => parseCursor(bad), bad).toThrow(CursorError);
    }
  });
});

describe("ResponseCache", () => {
  const entry = { owner: "o", base: {}, data: {}, path: [], items: [], apiNext: null };
  it("returns what was put and forgets after the TTL", () => {
    let now = 1000;
    const cache = new ResponseCache(10 * 60 * 1000, 20, () => now);
    const id = cache.put(entry);
    expect(cache.get(id)).toBeTruthy();
    now += 11 * 60 * 1000;
    expect(cache.get(id)).toBeUndefined();
  });
  it("keeps at most 20 entries", () => {
    const cache = new ResponseCache();
    const ids = Array.from({ length: 25 }, () => cache.put(entry));
    expect(cache.get(ids[0]!)).toBeUndefined();
    expect(cache.get(ids[24]!)).toBeTruthy();
  });
});

describe("fitting into the size budget", () => {
  const items = Array.from({ length: 50 }, (_, i) => ({ id: i, text: "x".repeat(100) }));
  const entry = { owner: "o", base: {}, data: { data: items }, path: ["data"], items, apiNext: null as string | null, at: 0 };

  it("pages through every item exactly once within the budget", () => {
    const got: number[] = [];
    let offset = 0;
    for (let guard = 0; guard < 100; guard++) {
      const f = fitEntry(entry, "entry123", offset, { ok: true }, 2000);
      expect(JSON.stringify(f.envelope).length).toBeLessThanOrEqual(2000);
      for (const it of (f.envelope.data as { data: { id: number }[] }).data) got.push(it.id);
      if (!f.nextCursor) break;
      expect(f.nextCursor).toMatch(/^mem\./);
      offset = (parseCursor(f.nextCursor) as { offset: number }).offset;
    }
    expect(got).toEqual(items.map((i) => i.id));
  });

  it("hands over the API's own cursor after the last cached item", () => {
    const last = fitEntry({ ...entry, apiNext: "api.next" }, "entry123", 49, { ok: true }, 5000);
    expect(last.nextCursor).toBe("api.next");
    expect(last.truncated).toBe(false);
  });

  it("always returns at least one item even when it alone exceeds the budget", () => {
    const f = fitEntry({ ...entry, items: [{ big: "z".repeat(5000) }], data: { data: [{ big: "z".repeat(5000) }] } }, "id", 0, {}, 500);
    expect((f.envelope.data as { data: unknown[] }).data).toHaveLength(1);
    expect(JSON.stringify(f.envelope).length).toBeLessThanOrEqual(500);
  });

  it("clips long strings and fits one huge object", () => {
    expect((clipStrings({ s: "a".repeat(10_000) }, 100) as { s: string }).s.length).toBeLessThan(200);
    const f = fitObject({ blob: "y".repeat(50_000), small: 1 }, { ok: true }, 3000, null);
    expect(JSON.stringify(f.envelope).length).toBeLessThanOrEqual(3000);
    expect(f.truncated).toBe(true);
  });
});
