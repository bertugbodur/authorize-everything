import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseRecipe } from "../../src/recipes/load.js";
import { indexFor, MAX_HITS, tokenize } from "../../src/recipes/search.js";

const base = readFileSync(new URL("../fixtures/fake-api.yaml", import.meta.url), "utf8");
const recipe = parseRecipe(base);

describe("operation search", () => {
  it("finds the right operation by words from its summary", () => {
    expect(indexFor(recipe).search("offset paging")[0]!.id).toBe("list_offset");
    expect(indexFor(recipe).search("link header")[0]!.id).toBe("list_linked");
    expect(indexFor(recipe).search("get one item by id")[0]!.id).toBe("get_item");
  });

  it("finds by operation id, camel/snake case and by prefix", () => {
    expect(indexFor(recipe).search("listBig")[0]!.id).toBe("list_big");
    expect(indexFor(recipe).search("echo")[0]!.id).toBe("echo_token");
  });

  it("flags write operations", () => {
    const hit = indexFor(recipe).search("remove item")[0]!;
    expect(hit).toMatchObject({ id: "remove_item", write: true, method: "POST" });
  });

  it("returns nothing for nonsense and never more than the cap", () => {
    expect(indexFor(recipe).search("zzzzqqqq")).toEqual([]);
    // /\r?\n/ so the fixture also matches when Git checked it out with Windows line endings (CRLF).
    const extra = Array.from({ length: 40 }, (_, i) => `  - { id: gadget_${i}, method: GET, path: /g${i}, summary_en: "Gadget ${i}" }\n`).join("");
    const withMany = base.replace(/operations:\r?\n/, (head) => head + extra);
    expect(withMany).not.toBe(base); // the insert point was found (a silent no-op once hid this)
    const many = parseRecipe(withMany);
    expect(indexFor(many).search("gadget")).toHaveLength(MAX_HITS);
  });

  it("is cached per recipe object", () => {
    expect(indexFor(recipe)).toBe(indexFor(recipe));
  });

  it("tokenizes camelCase and punctuation", () => {
    expect(tokenize("getUserById /users/{id}")).toEqual(["get", "user", "by", "id", "users", "id"]);
  });
});
