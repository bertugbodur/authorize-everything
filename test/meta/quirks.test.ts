import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readMetaUsage } from "../../src/auth/quirks/meta-rate-limit.js";
import { debugMetaToken } from "../../src/auth/quirks/meta-token-debug.js";
import { OAuthError, type OAuthContext, type OAuthMethod } from "../../src/auth/oauth.js";
import { getRefreshQuirk } from "../../src/auth/quirks/registry.js";
import { createRedactor } from "../../src/policy/redact.js";
import { DEFAULT_BLOCK_MS, RateLimitedError, RateLimiter, throttleDelayMs } from "../../src/policy/rate-limit.js";
import { parseRecipe } from "../../src/recipes/load.js";
import { DEBUG_SYSTEM_USER, fakeMeta } from "../helpers/fake-meta.js";

const insta = parseRecipe(readFileSync(new URL("../fixtures/instagram-sample.yaml", import.meta.url), "utf8"));
const TOKEN = "TEST_TOKEN_meta_user_aaaaaaaaaaaaaaaa";
const SECRET = "TEST_TOKEN_meta_secret_bbbbbbbbbbbb";

describe("meta_rate_limit: reading the usage headers", () => {
  it("reads X-App-Usage and takes the highest of the three numbers", () => {
    const r = readMetaUsage({ "x-app-usage": '{"call_count":28,"total_cputime":79,"total_time":25}' })!;
    expect(r).toMatchObject({ percent: 79, source: "X-App-Usage" });
  });

  it("reads X-Business-Use-Case-Usage per business and keeps the regain time in minutes", () => {
    const h = {
      "x-business-use-case-usage": JSON.stringify({
        "10000000001": [
          { type: "ads_insights", call_count: 100, total_cputime: 20, total_time: 30, estimated_time_to_regain_access: 12 },
          { type: "ads_management", call_count: 5, total_cputime: 1, total_time: 1, estimated_time_to_regain_access: 0 },
        ],
        "10000000002": [{ type: "instagram", call_count: 40, total_cputime: 2, total_time: 2 }],
      }),
    };
    const r = readMetaUsage(h)!;
    expect(r.percent).toBe(100);
    expect(r.regainMs).toBe(12 * 60_000);
    expect(r.source).toBe("X-Business-Use-Case-Usage");
  });

  it("reads X-Ad-Account-Usage (percent plus reset seconds at 100)", () => {
    expect(readMetaUsage({ "x-ad-account-usage": '{"acc_id_util_pct":9.67,"reset_time_duration":100,"ads_api_access_tier":"standard_access"}' })!.percent).toBeCloseTo(9.67);
    expect(readMetaUsage({ "x-ad-account-usage": '{"acc_id_util_pct":100,"reset_time_duration":300}' })!.regainMs).toBe(300_000);
  });

  it("picks the worst reading across headers", () => {
    const r = readMetaUsage({
      "x-app-usage": '{"call_count":10,"total_cputime":10,"total_time":10}',
      "x-ad-account-usage": '{"acc_id_util_pct":85}',
    })!;
    expect(r).toMatchObject({ percent: 85, source: "X-Ad-Account-Usage" });
  });

  it("ignores missing, malformed, hostile and negative values", () => {
    expect(readMetaUsage({})).toBeNull();
    expect(readMetaUsage({ "x-app-usage": "not json" })).toBeNull();
    expect(readMetaUsage({ "x-app-usage": '{"call_count":-5,"total_time":"abc"}' })).toBeNull();
    expect(readMetaUsage({ "x-app-usage": "[1,2]" })).toBeNull();
    expect(readMetaUsage({ "x-app-usage": `{"call_count":1,"pad":"${"x".repeat(30_000)}"}` })).toBeNull();
    expect(readMetaUsage({ "x-business-use-case-usage": '{"1":"nope","2":[null,5]}' })).toBeNull();
  });
});

describe("RateLimiter", () => {
  const setup = () => {
    let now = 1_000_000;
    const slept: number[] = [];
    const limiter = new RateLimiter({ now: () => now, sleep: async (ms) => void slept.push(ms) });
    return { limiter, slept, advance: (ms: number) => (now += ms) };
  };
  const usage = (pct: number, extra: object = {}) => ({ "x-app-usage": JSON.stringify({ call_count: pct, total_cputime: 1, total_time: 1, ...extra }) });

  it("lets calls through untouched below 80 %", async () => {
    const { limiter, slept } = setup();
    limiter.record("k", "meta_rate_limit", usage(79));
    expect(await limiter.beforeCall("k", "Meta")).toEqual({ waitedMs: 0 });
    expect(slept).toEqual([]);
    expect(limiter.status("k")).toMatchObject({ percent: 79, throttled: false, blocked: false });
  });

  it("waits between calls from 80 %, more the closer to 100 %", async () => {
    const { limiter, slept } = setup();
    limiter.record("k", "meta_rate_limit", usage(80));
    await limiter.beforeCall("k", "Meta");
    limiter.record("k", "meta_rate_limit", usage(99));
    await limiter.beforeCall("k", "Meta");
    expect(slept[0]).toBe(1000);
    expect(slept[1]).toBeGreaterThan(8000);
    expect(slept[1]).toBeLessThan(10_000);
    expect(throttleDelayMs(79.9)).toBe(0);
    expect(limiter.status("k").throttled).toBe(true);
  });

  it("stops at 100 %, says when to continue, and resumes afterwards", async () => {
    const { limiter, advance } = setup();
    limiter.record("k", "meta_rate_limit", { "x-business-use-case-usage": JSON.stringify({ "1": [{ type: "ads_insights", call_count: 100, estimated_time_to_regain_access: 7 }] }) });
    const err = await limiter.beforeCall("k", "Meta Ads").then(() => null, (e: unknown) => e as RateLimitedError);
    expect(err).toBeInstanceOf(RateLimitedError);
    expect(err!.message).toContain("Meta Ads");
    expect(err!.message).toContain("7 minutes");
    expect(err!.until.getTime()).toBe(1_000_000 + 7 * 60_000);
    expect(limiter.status("k")).toMatchObject({ blocked: true });
    advance(7 * 60_000 + 1);
    expect(await limiter.beforeCall("k", "Meta Ads")).toEqual({ waitedMs: 0 });
    expect(limiter.status("k").blocked).toBe(false);
  });

  it("uses a default wait when the provider gives no time", async () => {
    const { limiter } = setup();
    limiter.record("k", "meta_rate_limit", usage(100));
    const err = await limiter.beforeCall("k", "Meta").then(() => null, (e: unknown) => e as RateLimitedError);
    expect(err!.until.getTime()).toBe(1_000_000 + DEFAULT_BLOCK_MS);
  });

  it("forgets old readings (the provider's window rolls) and keeps connections apart", async () => {
    const { limiter, slept, advance } = setup();
    limiter.record("a", "meta_rate_limit", usage(90));
    advance(11 * 60_000);
    await limiter.beforeCall("a", "Meta");
    expect(slept).toEqual([]);
    limiter.record("a", "meta_rate_limit", usage(100));
    expect(await limiter.beforeCall("b", "Meta")).toEqual({ waitedMs: 0 });
  });

  it("only listens to headers when the recipe asks for the quirk", async () => {
    const { limiter } = setup();
    limiter.record("k", undefined, usage(100));
    limiter.record("k", "oauth2_standard_refresh", usage(100));
    expect(limiter.status("k").percent).toBeNull();
  });

  it("blocks after a 429 and clears a block when usage is reported lower", async () => {
    const { limiter } = setup();
    limiter.blockFor("k", 90_000);
    await expect(limiter.beforeCall("k", "Shop")).rejects.toThrow(/about 2 minutes/);
    limiter.record("k", "meta_rate_limit", usage(10));
    expect(limiter.status("k").blocked).toBe(false);
  });
});

describe("meta_token_debug", () => {
  const ctx = (fetchImpl: never) => ({ recipe: insta, redact: createRedactor([TOKEN]), fetchImpl });

  it("reads a never-expiring system user token and sends the token only to Graph, over https", async () => {
    const { fetchImpl, calls } = fakeMeta((c) => (c.url.pathname.endsWith("/debug_token") ? { json: DEBUG_SYSTEM_USER } : undefined));
    const info = await debugMetaToken(ctx(fetchImpl), TOKEN);
    expect(info).toMatchObject({ valid: true, type: "SYSTEM_USER", expiresAt: null, dataAccessExpiresAt: null });
    expect(info.scopes).toContain("instagram_basic");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url.origin).toBe("https://graph.facebook.com");
    expect(calls[0]!.url.pathname).toBe("/v25.0/debug_token");
    expect(calls[0]!.url.searchParams.get("input_token")).toBe(TOKEN);
    expect(calls[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("reads an expiring user token", async () => {
    const exp = Math.floor(Date.now() / 1000) + 50 * 86400;
    const { fetchImpl } = fakeMeta(() => ({ json: { data: { ...DEBUG_SYSTEM_USER.data, type: "USER", expires_at: exp, data_access_expires_at: exp + 86400 } } }));
    const info = await debugMetaToken(ctx(fetchImpl), TOKEN);
    expect(info.type).toBe("USER");
    expect(info.expiresAt!.getTime()).toBe(exp * 1000);
    expect(info.dataAccessExpiresAt!.getTime()).toBe((exp + 86400) * 1000);
  });

  it("reports an invalid token as invalid", async () => {
    const { fetchImpl } = fakeMeta(() => ({ json: { data: { is_valid: false, scopes: [], error: { code: 190, message: "Error validating access token: Session has expired" } } } }));
    expect((await debugMetaToken(ctx(fetchImpl), TOKEN)).valid).toBe(false);
  });

  it("refuses a recipe that does not list the Graph host, and odd answers", async () => {
    const other = { ...insta, hosts: ["graph.instagram.com"] };
    await expect(debugMetaToken({ ...ctx(fakeMeta(() => undefined).fetchImpl), recipe: other }, TOKEN)).rejects.toThrow(/does not list/);
    const { fetchImpl } = fakeMeta(() => ({ json: { surprise: true } }));
    await expect(debugMetaToken(ctx(fetchImpl), TOKEN)).rejects.toThrow(/expected format/);
  });

  it("never echoes the token in errors", async () => {
    const { fetchImpl } = fakeMeta(() => ({ status: 400, json: { error: { message: `Invalid OAuth access token ${TOKEN}` } } }));
    const err = await debugMetaToken(ctx(fetchImpl), TOKEN).then(() => null, (e: Error) => e);
    expect(err!.message).not.toContain(TOKEN);
  });

  it("drops scope names that are not plain permission names", async () => {
    const { fetchImpl } = fakeMeta(() => ({ json: { data: { ...DEBUG_SYSTEM_USER.data, scopes: ["ads_read", "<script>", 5, "x".repeat(300)] } } }));
    expect((await debugMetaToken(ctx(fetchImpl), TOKEN)).scopes).toEqual(["ads_read"]);
  });
});

describe("instagram_refresh", () => {
  const igRecipe = parseRecipe(readFileSync(new URL("../../recipes/instagram-login.yaml", import.meta.url), "utf8"));
  const method = igRecipe.auth.methods.find((m) => m.type === "oauth2_code") as OAuthMethod;
  const make = (fetchImpl: never, over: Partial<OAuthContext> = {}): OAuthContext => ({
    recipe: igRecipe,
    method,
    clientId: "200000000000001",
    clientSecret: SECRET,
    redact: createRedactor([TOKEN, SECRET]),
    fetchImpl,
    now: () => new Date("2026-12-13T12:00:00Z"),
    ...over,
  });
  const quirk = getRefreshQuirk("instagram_refresh")!;

  it("swaps the short-lived token for a 60-day one (GET, only on graph.instagram.com)", async () => {
    const { fetchImpl, calls } = fakeMeta((c) => (c.url.pathname === "/access_token" ? { json: { access_token: "TEST_TOKEN_long_lived_cccccccccc", token_type: "bearer", expires_in: 5184000 } } : undefined));
    const out = await quirk.afterCodeExchange!(make(fetchImpl), { accessToken: TOKEN, expiresAt: null, refreshExpiresAt: null });
    expect(out.accessToken).toBe("TEST_TOKEN_long_lived_cccccccccc");
    expect(out.expiresAt!.toISOString()).toBe("2027-02-11T12:00:00.000Z");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("GET");
    expect(calls[0]!.url.origin).toBe("https://graph.instagram.com");
    expect(Object.fromEntries(calls[0]!.url.searchParams)).toEqual({ grant_type: "ig_exchange_token", client_secret: SECRET, access_token: TOKEN });
  });

  it("needs the app secret for the swap", async () => {
    const { fetchImpl, calls } = fakeMeta(() => undefined);
    await expect(quirk.afterCodeExchange!(make(fetchImpl, { clientSecret: undefined }), { accessToken: TOKEN, expiresAt: null, refreshExpiresAt: null })).rejects.toThrow(/app secret/);
    expect(calls).toHaveLength(0);
  });

  it("extends a token with ig_refresh_token", async () => {
    const { fetchImpl, calls } = fakeMeta((c) => (c.url.pathname === "/refresh_access_token" ? { json: { access_token: "TEST_TOKEN_extended_dddddddddddd", token_type: "bearer", expires_in: 5184000 } } : undefined));
    const out = await quirk.refresh(make(fetchImpl), { accessToken: TOKEN });
    expect(out.accessToken).toBe("TEST_TOKEN_extended_dddddddddddd");
    expect(Object.fromEntries(calls[0]!.url.searchParams)).toEqual({ grant_type: "ig_refresh_token", access_token: TOKEN });
  });

  it("says the user must sign in again when Instagram calls the token expired", async () => {
    const { fetchImpl } = fakeMeta(() => ({ status: 400, json: { error: { message: `Error validating access token: Session has expired. ${TOKEN}`, type: "OAuthException", code: 190 } } }));
    const err = await quirk.refresh(make(fetchImpl), { accessToken: TOKEN }).then(() => null, (e: OAuthError) => e);
    expect(err).toBeInstanceOf(OAuthError);
    expect(err!.kind).toBe("invalid_grant");
    expect(err!.message).not.toContain(TOKEN);
  });

  it("keeps a failure of the provider (5xx) separate from a dead token", async () => {
    const { fetchImpl } = fakeMeta(() => ({ status: 503, json: { error: { message: "Service unavailable" } } }));
    const err = await quirk.refresh(make(fetchImpl), { accessToken: TOKEN }).then(() => null, (e: OAuthError) => e);
    expect(err!.kind).toBe("failed");
  });

  it("will not send anything when the recipe does not list graph.instagram.com", async () => {
    const { fetchImpl, calls } = fakeMeta(() => undefined);
    const bad = { ...igRecipe, hosts: ["graph.facebook.com"] };
    await expect(quirk.refresh(make(fetchImpl, { recipe: bad }), { accessToken: TOKEN })).rejects.toThrow(/does not list/);
    expect(calls).toHaveLength(0);
  });

  it("rejects an answer without a usable token", async () => {
    const { fetchImpl } = fakeMeta(() => ({ json: { access_token: "has space", expires_in: 1 } }));
    await expect(quirk.refresh(make(fetchImpl), { accessToken: TOKEN })).rejects.toThrow(/expected format/);
  });
});
