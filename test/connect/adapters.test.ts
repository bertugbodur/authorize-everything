import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { applyAuth, fieldsFor, isSupported, validateSecretValue } from "../../src/auth/adapters.js";
import { parseRecipe } from "../../src/recipes/load.js";
import { buildOperationRequest, pathPlaceholders, RequestBuildError } from "../../src/recipes/request-builder.js";

const shop = parseRecipe(readFileSync(new URL("../fixtures/fake-shop.yaml", import.meta.url), "utf8"));
const insta = parseRecipe(readFileSync(new URL("../fixtures/instagram-sample.yaml", import.meta.url), "utf8"));
const method = (id: string) => shop.auth.methods.find((m) => m.id === id)!;

describe("auth adapters", () => {
  it("applies each static method the right way", () => {
    expect(applyAuth(method("api_key"), { api_key: "k1" })).toEqual({ headers: { "X-Api-Key": "k1" }, query: {} });
    expect(applyAuth(method("api_key_query"), { api_key: "k1" })).toEqual({ headers: {}, query: { key: "k1" } });
    expect(applyAuth(method("bearer"), { token: "t1" }).headers.authorization).toBe("Bearer t1");
    expect(applyAuth(method("manual"), { token: "t1" }).headers.authorization).toBe("Bearer t1");
    const basic = applyAuth(method("basic"), { key_id: "id", key_secret: "sec" }).headers.authorization!;
    expect(Buffer.from(basic.replace("Basic ", ""), "base64").toString()).toBe("id:sec");
  });

  it("rejects a basic key id with a colon and missing secrets", () => {
    expect(() => applyAuth(method("basic"), { key_id: "a:b", key_secret: "s" })).toThrow("colon");
    expect(() => applyAuth(method("bearer"), {})).toThrow("missing secret");
  });

  it("names the fields each method needs", () => {
    expect(fieldsFor(method("basic")).map((f) => f.name)).toEqual(["key_id", "key_secret"]);
    const oauth = insta.auth.methods.find((m) => m.type === "oauth2_code")!;
    expect(fieldsFor(oauth).map((f) => [f.name, f.secret ?? true, f.optional ?? false])).toEqual([
      ["client_id", false, false],
      ["client_secret", true, false],
    ]);
  });

  it("supports implemented quirks, but a quirk on any other kind of method fails closed", () => {
    const oauth = insta.auth.methods.find((m) => m.type === "oauth2_code")!; // refresh: meta_fb_exchange
    const manual = insta.auth.methods.find((m) => m.id === "system_user")!; // quirk: meta_token_debug
    expect(isSupported(oauth)).toBe(true);
    expect(isSupported(manual)).toBe(true);
    // A token-inspection quirk makes no sense on a bearer method, and a header-only quirk is not a method quirk.
    expect(isSupported({ ...manual, type: "bearer" } as never)).toBe(false);
    expect(isSupported({ ...manual, quirk: "meta_rate_limit" } as never)).toBe(false);
    expect(isSupported({ ...manual, quirk: "meta_fb_exchange" } as never)).toBe(false);
  });

  it("only accepts header-safe secret values", () => {
    const f = { name: "token", label: "Token" };
    expect(validateSecretValue(f, "abc_DEF-123.~")).toBeNull();
    for (const bad of ["", "a b", "a\nb", "a\r\nX: y", "tab\there", "ünï"]) expect(validateSecretValue(f, bad)).not.toBeNull();
  });
});

describe("request builder", () => {
  const op = (id: string, r = insta) => r.operations.find((o) => o.id === id)!;

  it("builds https URLs on the recipe's first host, with api_version and default params", () => {
    const built = buildOperationRequest(insta, op("list_media"), { pathParams: { ig_user_id: "1789" } });
    expect(built.host).toBe("graph.facebook.com");
    const u = new URL(built.url);
    expect(u.protocol).toBe("https:");
    expect(u.pathname).toBe("/v25.0/1789/media");
    expect(u.searchParams.get("limit")).toBe("25");
  });

  it("finds path placeholders and refuses missing or hostile values", () => {
    expect(pathPlaceholders("/{a}/x/{b}/{a}")).toEqual(["a", "b"]);
    for (const bad of [undefined, "", "../x", "a/b", "a?b=1", "a#b", "x".repeat(101), "."]) {
      expect(() => buildOperationRequest(insta, op("list_media"), { pathParams: bad === undefined ? {} : { ig_user_id: bad } })).toThrow(RequestBuildError);
    }
  });

  it("the host can never come from input", () => {
    const built = buildOperationRequest(insta, op("list_media"), {
      pathParams: { ig_user_id: "1" },
      query: { host: "evil.example", next: "https://evil.example" },
    });
    expect(built.host).toBe("graph.facebook.com");
    expect(new URL(built.url).hostname).toBe("graph.facebook.com");
  });

  it("local test recipes use http on localhost and need a port", () => {
    expect(() => buildOperationRequest(shop, op("list_orders", shop))).toThrow("local port");
    expect(buildOperationRequest(shop, op("list_orders", shop), { localPort: 4321 }).url).toBe("http://localhost:4321/orders?limit=10");
  });
});
