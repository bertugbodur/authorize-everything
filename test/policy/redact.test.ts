import { describe, expect, it } from "vitest";
import { createRedactor, REDACTED } from "../../src/policy/redact.js";

describe("redactor", () => {
  it("masks known secret values in every encoding", () => {
    const secret = "TEST_TOKEN_abc/def+123==";
    const redact = createRedactor([secret]);
    for (const form of [
      secret,
      encodeURIComponent(secret),
      JSON.stringify(secret).slice(1, -1),
      Buffer.from(secret).toString("base64"),
    ]) {
      const out = redact(`error near ${form} here`);
      expect(out).not.toContain(form);
      expect(out).toContain(REDACTED);
    }
  });

  it("masks well-known token shapes without knowing the value", () => {
    const redact = createRedactor();
    const samples = [
      "Authorization: Bearer abcdefghijklmnop12345",
      "Authorization: Basic dXNlcjpwYXNzd29yZA==",
      "token EAAGm0PX4ZCpsBAFAKEFAKEFAKE123",
      "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig",
      "https://api.example.com/x?access_token=SUPERSECRETVALUE&limit=5",
      '{"client_secret":"s3cr3tvalue"}',
    ];
    for (const sample of samples) {
      const out = redact(sample);
      expect(out).toContain(REDACTED);
    }
    expect(redact(samples[4]!)).toContain("limit=5");
    expect(redact(samples[4]!)).not.toContain("SUPERSECRETVALUE");
    expect(redact(samples[5]!)).not.toContain("s3cr3tvalue");
  });

  it("masks the longer secret as a whole when one contains another", () => {
    const redact = createRedactor(["abcd", "abcd-efgh-ijkl"]);
    expect(redact("x abcd-efgh-ijkl y")).toBe(`x ${REDACTED} y`);
  });

  it("picks up secrets added later and ignores tiny values", () => {
    const redact = createRedactor();
    redact.add("late-secret-value", "ab");
    expect(redact("late-secret-value ab")).toBe(`${REDACTED} ab`);
  });

  it("leaves ordinary text alone", () => {
    const redact = createRedactor(["supersecret"]);
    expect(redact("Instagram'a bağlandı. 3 gönderi bulundu.")).toBe("Instagram'a bağlandı. 3 gönderi bulundu.");
  });
});
