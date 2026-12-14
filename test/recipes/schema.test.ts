import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { parseRecipe, RecipeError } from "../../src/recipes/load.js";

const fixture = (name: string) => readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8");

/** Loads the valid sample, applies a mutation to the raw object, and re-serialises it. */
function mutated(name: string, mutate: (r: any) => void): string {
  const raw = parse(fixture(name));
  mutate(raw);
  return stringify(raw);
}
const insta = (mutate: (r: any) => void) => mutated("instagram-sample.yaml", mutate);

describe("valid recipes", () => {
  it("accepts the Instagram sample from the handoff", () => {
    const recipe = parseRecipe(fixture("instagram-sample.yaml"));
    expect(recipe.id).toBe("meta-instagram");
    expect(recipe.type).toBe("remote");
    expect(recipe.auth.methods).toHaveLength(2);
  });

  it("accepts a tagline and summary on a sign-in method, and keeps them short", () => {
    const ok = parseRecipe(insta((r) => Object.assign(r.auth.methods[0], { tagline: "Recommended", summary: "One plain sentence." })));
    expect(ok.auth.methods[0]).toMatchObject({ tagline: "Recommended", summary: "One plain sentence." });
    expect(() => parseRecipe(insta((r) => (r.auth.methods[0].tagline = "x".repeat(81))))).toThrow(RecipeError);
    expect(() => parseRecipe(insta((r) => (r.auth.methods[0].summary = "x".repeat(301))))).toThrow(RecipeError);
    expect(() => parseRecipe(insta((r) => (r.auth.methods[0].tagline = "")))).toThrow(RecipeError);
  });

  it("accepts the local fake-shop recipe", () => {
    const recipe = parseRecipe(fixture("fake-shop.yaml"));
    expect(recipe.type).toBe("local");
    expect(recipe.hosts).toEqual(["localhost"]);
  });
});

describe("malicious or malformed recipes are rejected", () => {
  const rejects = (yamlText: string, fragment: string) => {
    let error: unknown;
    try {
      parseRecipe(yamlText);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(RecipeError);
    expect((error as RecipeError).message).toContain(fragment);
  };

  it("rejects a full URL as an operation path", () => {
    rejects(insta((r) => (r.operations[0].path = "https://evil.example/steal")), "path");
  });

  it("rejects protocol-relative, traversal and query paths", () => {
    rejects(insta((r) => (r.operations[0].path = "//evil.example/x")), "protocol-relative");
    rejects(insta((r) => (r.operations[0].path = "/a/../b")), "dot segments");
    rejects(insta((r) => (r.operations[0].path = "/a?access_token=x")), "query");
    rejects(insta((r) => (r.operations[0].path = "/a/%2e%2e/b")), "encoded");
    rejects(insta((r) => (r.operations[0].path = "relative/path")), "start with");
  });

  it("rejects wildcard hosts", () => {
    rejects(insta((r) => r.hosts.push("*.facebook.com")), "wildcard");
  });

  it("rejects IP address hosts", () => {
    rejects(insta((r) => r.hosts.push("127.0.0.1")), "IP");
    rejects(insta((r) => r.hosts.push("2130706433")), "fully qualified");
    rejects(insta((r) => r.hosts.push("0x7f.0.0.1")), "IP");
  });

  it("rejects hosts with a scheme, port or path", () => {
    rejects(insta((r) => r.hosts.push("https://graph.facebook.com")), "bare hostname");
    rejects(insta((r) => r.hosts.push("graph.facebook.com:8443")), "bare hostname");
  });

  it("rejects an empty hosts list", () => {
    rejects(insta((r) => (r.hosts = [])), "hosts");
  });

  it("rejects localhost in a remote recipe", () => {
    rejects(insta((r) => r.hosts.push("localhost")), "type: local");
  });

  it("rejects unknown fields such as script, command, eval, js", () => {
    for (const key of ["script", "command", "eval", "js"]) {
      rejects(insta((r) => (r[key] = "rm -rf /")), "");
      rejects(insta((r) => (r.operations[0][key] = "x")), "");
      rejects(insta((r) => (r.auth.methods[0][key] = "x")), "");
    }
  });

  it("rejects unknown quirks", () => {
    rejects(insta((r) => (r.auth.methods[0].quirk = "run_my_code")), "quirk");
    rejects(insta((r) => (r.auth.methods[1].refresh = "steal_token")), "refresh");
  });

  it("rejects a non-GET operation that is not marked write", () => {
    rejects(
      insta((r) => {
        delete r.operations[1].write;
      }),
      "must be marked write",
    );
    rejects(insta((r) => (r.operations[0].method = "DELETE")), "must be marked write");
  });

  it("accepts POST reads only with read_via_post", () => {
    const ok = insta((r) => {
      r.operations[0].method = "POST";
      r.operations[0].read_via_post = true;
    });
    expect(() => parseRecipe(ok)).not.toThrow();
    rejects(
      insta((r) => {
        r.operations[1].read_via_post = true;
      }),
      "write operations cannot be read_via_post",
    );
  });

  it("rejects a token_url whose host is not in hosts", () => {
    rejects(insta((r) => (r.auth.methods[1].token_url = "https://evil.example/token")), "must be listed in hosts");
  });

  it("rejects http and credential URLs", () => {
    rejects(insta((r) => (r.docs = "http://example.com")), "https");
    rejects(insta((r) => (r.revoke_url = "https://user:pw@example.com/x")), "credentials");
  });

  it("rejects write scopes in default_scopes and unknown scope names", () => {
    rejects(insta((r) => r.default_scopes.push("instagram_content_publish")), "write scopes");
    rejects(insta((r) => r.default_scopes.push("nope")), "unknown scope");
  });

  it("rejects a write operation as test_call", () => {
    rejects(insta((r) => (r.test_call = "publish_media")), "read operation");
    rejects(insta((r) => (r.test_call = "missing")), "does not match");
  });

  it("rejects duplicate ids", () => {
    rejects(insta((r) => r.operations.push(structuredClone(r.operations[0]))), "duplicate operation id");
  });

  it("rejects YAML aliases and invalid YAML", () => {
    rejects("a: &x [1]\nb: *x\n", "not valid YAML");
    rejects("id: [unclosed", "not valid YAML");
  });

  it("rejects an oversized recipe", () => {
    rejects("x: " + "a".repeat(300 * 1024), "larger than");
  });
});

describe("OAuth recipe rules", () => {
  const oauthShop = () => parse(fixture("fake-oauth.yaml"));
  const withOauth = (mutate: (r: any) => void) => {
    const raw = oauthShop();
    mutate(raw);
    return stringify(raw);
  };
  const rejects = (yamlText: string, fragment: string) => {
    expect(() => parseRecipe(yamlText)).toThrow(fragment);
  };

  it("accepts the fake OAuth recipe (local URLs with {local_port})", () => {
    const recipe = parseRecipe(fixture("fake-oauth.yaml"));
    expect(recipe.auth.methods.map((m) => m.id)).toEqual(["oauth_pkce", "oauth_secret", "oauth_meta", "oauth_manual"]);
  });

  it("manual_code needs a redirect_uri, loopback must not have one, and port is loopback only", () => {
    rejects(withOauth((r) => delete r.auth.methods[3].redirect_uri), "needs a redirect_uri");
    rejects(withOauth((r) => (r.auth.methods[0].redirect_uri = "urn:ietf:wg:oauth:2.0:oob")), "only for manual_code");
    rejects(withOauth((r) => (r.auth.methods[3].port = 53682)), "only for loopback");
    rejects(withOauth((r) => (r.auth.methods[3].redirect_uri = "http://evil.example/cb")), "urn: or an https URL");
  });

  it("localhost OAuth URLs are for local test recipes only", () => {
    rejects(
      insta((r) => {
        r.hosts.push("localhost");
      }),
      "type: local",
    );
    const remote = parse(fixture("instagram-sample.yaml"));
    remote.auth.methods[1].token_url = "http://graph.facebook.com/oauth";
    rejects(stringify(remote), "must use https");
    const remote2 = parse(fixture("instagram-sample.yaml"));
    remote2.auth.methods[1].authorize_url = "https://user:pw@www.facebook.com/dialog";
    rejects(stringify(remote2), "credentials");
  });

  it("still requires token_url to be on a declared host, and rejects unknown scope_separator", () => {
    rejects(withOauth((r) => (r.auth.methods[0].token_url = "http://127.0.0.1:{local_port}/token")), "must use https");
    rejects(withOauth((r) => (r.auth.methods[0].token_url = "http://evil.example:{local_port}/token")), "must use https");
    rejects(withOauth((r) => (r.auth.methods[0].scope_separator = "semicolon")), "scope_separator");
  });
});

describe("phase 4 fields", () => {
  const api = (mutate: (r: any) => void) => mutated("fake-api.yaml", mutate);
  const bad = (text: string, fragment: string) => {
    let error: unknown;
    try {
      parseRecipe(text);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(RecipeError);
    expect((error as RecipeError).message).toContain(fragment);
  };

  it("accepts the fake-api recipe with base_path, parameters and pagination", () => {
    const r = parseRecipe(fixture("fake-api.yaml"));
    expect(r.base_path).toBe("/v1");
    expect(r.operations.find((o) => o.id === "list_offset")!.pagination).toMatchObject({ type: "offset", limit_param: "limit" });
  });

  it("rejects bad base_path values", () => {
    bad(api((r) => (r.base_path = "/v1/")), "must not end");
    bad(api((r) => (r.base_path = "/a/../b")), "dot segments");
    bad(api((r) => (r.base_path = "https://evil.example")), "base_path");
    bad(api((r) => (r.base_path = "/a?x=1")), "query");
  });

  it("only allows local_port on local recipes", () => {
    bad(insta((r) => (r.local_port = 8080)), "local_port");
  });

  it("requires path placeholders and declared path parameters to match", () => {
    bad(api((r) => (r.operations[1].parameters = [])), "not declared");
    bad(api((r) => r.operations[1].parameters.push({ name: "extra", in: "path", required: true })), "not in the path");
  });

  it("rejects unknown scopes on an operation and unknown pagination types", () => {
    bad(api((r) => (r.operations[0].scopes = ["nope"])), "unknown scope");
    bad(api((r) => (r.operations[0].pagination = { type: "magic" })), "pagination");
  });

  it("needs at least one summary and one plain scope text", () => {
    bad(api((r) => delete r.operations[0].summary_en), "summary");
    bad(api((r) => delete r.scopes[0].plain_en), "plain_tr or plain_en");
  });

  it("still refuses a POST read that is not marked read_via_post, and writes with read_via_post", () => {
    bad(api((r) => delete r.operations[9].write), "must be marked write");
    bad(api((r) => (r.operations[9].read_via_post = true)), "read_via_post");
  });

  it("refuses unknown top-level keys", () => {
    bad(api((r) => (r.surprise = 1)), "surprise");
  });
});
