import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRedactor } from "../../src/policy/redact.js";
import { requestJson, RequestError } from "../../src/policy/request.js";

const TOKEN = "TEST_TOKEN_reflected_value_123";

let server: Server;
let base: string; // http://127.0.0.1:port
let alt: string; // http://localhost:port  (same server, different host name)
const seen: { path: string; host: string; auth: string | undefined }[] = [];

function handler(req: IncomingMessage, res: import("node:http").ServerResponse) {
  seen.push({ path: req.url ?? "", host: String(req.headers.host).split(":")[0]!, auth: req.headers.authorization });
  const url = new URL(req.url ?? "/", "http://x");
  switch (url.pathname) {
    case "/ok":
      res.setHeader("content-type", "application/json");
      res.setHeader("x-app-usage", '{"call_count":12}');
      res.setHeader("set-cookie", "session=SHOULD_NOT_LEAK");
      res.end(JSON.stringify({ hello: "world" }));
      break;
    case "/reflect": // an error that echoes the credential back
      res.statusCode = 401;
      res.end(JSON.stringify({ error: { message: `Invalid OAuth access token: ${req.headers.authorization} (${TOKEN})` } }));
      break;
    case "/reflect-url":
      res.statusCode = 400;
      res.end(`bad request for ${req.url}`);
      break;
    case "/redirect-other":
      res.statusCode = 302;
      res.setHeader("location", `${alt}/ok`);
      res.end();
      break;
    case "/redirect-same":
      res.statusCode = 302;
      res.setHeader("location", "/ok");
      res.end();
      break;
    case "/redirect-evil":
      res.statusCode = 302;
      res.setHeader("location", "https://evil.example/steal");
      res.end();
      break;
    case "/loop":
      res.statusCode = 302;
      res.setHeader("location", "/loop");
      res.end();
      break;
    case "/slow":
      setTimeout(() => res.end("{}"), 2000);
      break;
    case "/big":
      res.end(JSON.stringify({ blob: "x".repeat(50_000) }));
      break;
    case "/html":
      res.end("<html>not json</html>");
      break;
    default:
      res.statusCode = 404;
      res.end("{}");
  }
}

beforeAll(async () => {
  server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;
  alt = `http://localhost:${port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

const common = { allowedHosts: ["127.0.0.1"], allowLoopbackHttp: true, headers: { authorization: `Bearer ${TOKEN}` } };

async function failure(p: Promise<unknown>): Promise<RequestError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(RequestError);
    return e as RequestError;
  }
  throw new Error("expected the request to fail");
}

describe("requestJson", () => {
  it("returns parsed JSON and only safe headers", async () => {
    const res = await requestJson<{ hello: string }>({ ...common, url: `${base}/ok` });
    expect(res.data.hello).toBe("world");
    expect(res.headers["x-app-usage"]).toBe('{"call_count":12}');
    expect(res.headers["set-cookie"]).toBeUndefined();
  });

  it("does not leak a token that the error body reflects back", async () => {
    const redact = createRedactor([TOKEN]);
    const err = await failure(requestJson({ ...common, redact, url: `${base}/reflect` }));
    expect(err.code).toBe("http_error");
    expect(err.status).toBe(401);
    expect(err.message).not.toContain(TOKEN);
    expect(err.message).not.toContain("Bearer");
    expect(JSON.stringify(err)).not.toContain(TOKEN);
    expect(err.stack ?? "").not.toContain(TOKEN);
  });

  it("redacts the token even when no secret was registered (pattern based)", async () => {
    const err = await failure(requestJson({ ...common, url: `${base}/reflect` }));
    expect(err.message).not.toContain(TOKEN);
  });

  it("redacts secrets that appear in the request URL echoed by the server", async () => {
    const err = await failure(requestJson({ ...common, url: `${base}/reflect-url?access_token=${TOKEN}&limit=3` }));
    expect(err.message).not.toContain(TOKEN);
  });

  it("refuses hosts that are not on the allow list", async () => {
    const err = await failure(requestJson({ ...common, allowedHosts: ["graph.facebook.com"], url: `${base}/ok` }));
    expect(err.code).toBe("host_not_allowed");
  });

  it("matches hosts exactly, not by suffix", async () => {
    const err = await failure(
      requestJson({ ...common, allowedHosts: ["example.com"], url: "https://example.com.evil.test/x" }),
    );
    expect(err.code).toBe("host_not_allowed");
  });

  it("refuses plain http unless it is loopback and explicitly enabled", async () => {
    const e1 = await failure(requestJson({ ...common, allowLoopbackHttp: false, url: `${base}/ok` }));
    expect(e1.code).toBe("insecure_scheme");
    const e2 = await failure(
      requestJson({ ...common, allowedHosts: ["api.example.com"], allowLoopbackHttp: true, url: "http://api.example.com/x" }),
    );
    expect(e2.code).toBe("insecure_scheme");
  });

  it("refuses URLs with embedded credentials", async () => {
    const err = await failure(requestJson({ ...common, url: `http://user:pw@127.0.0.1:1/ok` }));
    expect(err.code).toBe("invalid_url");
  });

  it("blocks a redirect to a different host and never sends the Authorization header there", async () => {
    seen.length = 0;
    const err = await failure(
      requestJson({ ...common, allowedHosts: ["127.0.0.1"], url: `${base}/redirect-other` }),
    );
    expect(err.code).toBe("redirect_blocked");
    expect(seen.filter((s) => s.host === "localhost")).toHaveLength(0);
  });

  it("blocks a redirect to an external host", async () => {
    const err = await failure(requestJson({ ...common, url: `${base}/redirect-evil` }));
    expect(err.code).toBe("redirect_blocked");
  });

  it("follows a redirect inside the allowed host", async () => {
    const res = await requestJson<{ hello: string }>({ ...common, url: `${base}/redirect-same` });
    expect(res.data.hello).toBe("world");
  });

  it("gives up on redirect loops", async () => {
    const err = await failure(requestJson({ ...common, url: `${base}/loop`, maxRedirects: 2 }));
    expect(err.code).toBe("redirect_blocked");
  });

  it("times out", async () => {
    const err = await failure(requestJson({ ...common, url: `${base}/slow`, timeoutMs: 100 }));
    expect(err.code).toBe("timeout");
  });

  it("caps the response size", async () => {
    const err = await failure(requestJson({ ...common, url: `${base}/big`, maxBytes: 1000 }));
    expect(err.code).toBe("too_large");
  });

  it("reports invalid JSON without echoing the body", async () => {
    const err = await failure(requestJson({ ...common, url: `${base}/html` }));
    expect(err.code).toBe("invalid_json");
    expect(err.message).not.toContain("html");
  });

  it("network errors do not expose the URL or headers", async () => {
    const err = await failure(
      requestJson({ ...common, allowedHosts: ["127.0.0.1"], url: `http://127.0.0.1:1/ok?access_token=${TOKEN}` }),
    );
    expect(err.code).toBe("network");
    expect(err.message).not.toContain(TOKEN);
    expect(err.message).not.toContain("127.0.0.1");
  });
});
