import { describe, expect, it } from "vitest";
// @ts-expect-error plain JavaScript module
import { scanFiles, scanText } from "../../scripts/scan-secrets.mjs";

// Values are assembled at run time so this file itself holds no key-shaped text.
const long = (n: number, c = "a") => c.repeat(n);
const hits = (text: string) => (scanText(text) as { rule: string }[]).map((h) => h.rule);

describe("secret scan", () => {
  it("finds key-shaped text", () => {
    expect(hits(`token = "EAA${long(60)}"`)).toContain("Meta/Facebook access token");
    expect(hits(`x ghp_${long(36)}`)).toContain("GitHub token");
    expect(hits(`x AKIA${long(16, "A")}`)).toContain("AWS access key id");
    expect(hits(`-----BEGIN ${"RSA "}PRIVATE KEY-----`)).toContain("private key block");
    expect(hits(`client_secret: "${long(32, "b")}"`)).toContain("key with a long literal value");
    expect(hits(`sk-ant-${long(30)}`)).toContain("Anthropic key");
  });

  it("finds personal paths and e-mail addresses", () => {
    expect(hits(`open ${"C:\\Users\\"}someone${"\\Desktop\\x"}`)).toContain("personal path");
    expect(hits(`mail ${"someone"}@${"gmail.com"}`)).toContain("e-mail address");
  });

  it("lets made-up values and harmless text through", () => {
    expect(hits(`token: "TEST_TOKEN_${long(30)}"`)).toEqual([]);
    expect(hits(`189630948+name@users.noreply.github.com`)).toEqual([]);
    expect(hits(`https://user:pw@www.facebook.com/dialog`)).toEqual([]);
    expect(hits(`C:/Users/you/project/`)).toEqual([]);
    expect(hits(`const token = await getToken();`)).toEqual([]);
  });

  it("flags files that must stay local, and skips binaries", () => {
    const read = (f: string) => Buffer.from(f.endsWith(".png") ? "\u0000EAA" + long(60) : "ok");
    const found = scanFiles([".env", "a/b.token", "X-DEVIR.md", "pic.png", "src/x.ts"], read) as { file: string }[];
    expect(found.map((f) => f.file).sort()).toEqual([".env", "X-DEVIR.md", "a/b.token"]);
  });

  it("never prints the matching text", () => {
    const found = scanText(`token = "EAA${long(60)}"`, "f.ts");
    expect(JSON.stringify(found)).not.toContain("EAA");
  });
});
