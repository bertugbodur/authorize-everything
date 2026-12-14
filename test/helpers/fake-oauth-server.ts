import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/** A fake OAuth provider plus a tiny resource API (/orders). No real service is ever contacted. */

export interface FakeOAuthOptions {
  clientId: string;
  clientSecret: string;
  /** Access token lifetime in seconds reported to the client. */
  accessTtl?: number;
  /** Also report when the refresh token dies. */
  refreshTtl?: number;
}

export interface TokenRequest {
  grant: string;
  form: Record<string, string>;
  host: string;
}

export interface FakeOAuth {
  port: number;
  tokenRequests: TokenRequest[];
  authorizeRequests: URLSearchParams[];
  ordersRequests: { auth: string }[];
  /** Behaviour switches for tests. */
  mode: { callback: "approve" | "deny" | "badstate"; tokenStatus?: number };
  /** The browser side: "presses Allow" and returns what the provider shows or where it redirects. */
  authorize(url: string): Promise<{ location?: string; body?: string; status: number }>;
  revokeRefreshTokens(): void;
  validAccessTokens(): string[];
  close(): Promise<void>;
}

const b64url = (b: Buffer) => b.toString("base64url");

export async function startFakeOAuth(opts: FakeOAuthOptions): Promise<FakeOAuth> {
  const ttl = opts.accessTtl ?? 3600;
  const codes = new Map<string, { redirectUri: string; challenge?: string; used: boolean }>();
  const access = new Set<string>();
  const refresh = new Set<string>();
  const tokenRequests: TokenRequest[] = [];
  const authorizeRequests: URLSearchParams[] = [];
  const ordersRequests: { auth: string }[] = [];
  const mode: FakeOAuth["mode"] = { callback: "approve" };
  let counter = 0;
  let port = 0;

  const newAccess = (prefix = "access") => {
    const t = `TEST_TOKEN_${prefix}_${++counter}_${randomBytes(4).toString("hex")}`;
    access.add(t);
    return t;
  };
  const newRefresh = () => {
    const t = `TEST_TOKEN_refresh_${++counter}_${randomBytes(4).toString("hex")}`;
    refresh.add(t);
    return t;
  };

  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const send = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(body));
    };

    if (url.pathname === "/orders") {
      const auth = String(req.headers.authorization ?? "");
      ordersRequests.push({ auth });
      if (!auth.startsWith("Bearer ") || !access.has(auth.slice(7))) return send(401, { error: "invalid token", got: auth });
      return send(200, { orders: [{ id: "o1" }] });
    }

    if (url.pathname === "/authorize") {
      authorizeRequests.push(url.searchParams);
      return send(200, { note: "the test calls authorize() instead of using a real browser" });
    }

    if (url.pathname === "/token-redirect") {
      res.writeHead(302, { location: `http://127.0.0.1:${port}/token` });
      return void res.end();
    }

    if (url.pathname === "/token" && req.method === "POST") {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const form = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString("utf8")));
        tokenRequests.push({ grant: form.grant_type ?? "", form, host: String(req.headers.host).split(":")[0]! });
        if (mode.tokenStatus) return send(mode.tokenStatus, { error: "server_error" });

        // Hostile on purpose: errors reflect the secrets they were given.
        const reject = (error: string) =>
          send(400, {
            error,
            error_description: `bad request: client_secret=${form.client_secret ?? ""} code=${form.code ?? ""} refresh_token=${form.refresh_token ?? ""} fb_exchange_token=${form.fb_exchange_token ?? ""}`,
          });

        if (form.client_id !== opts.clientId) return reject("invalid_client");
        const secretGiven = form.client_secret !== undefined;
        if (secretGiven && form.client_secret !== opts.clientSecret) return reject("invalid_client");

        if (form.grant_type === "authorization_code") {
          const c = codes.get(form.code ?? "");
          if (!c || c.used || c.redirectUri !== form.redirect_uri) return reject("invalid_grant");
          c.used = true;
          if (c.challenge) {
            const expected = b64url(createHash("sha256").update(form.code_verifier ?? "").digest());
            if (expected !== c.challenge) return reject("invalid_grant");
          } else if (!secretGiven) {
            return reject("invalid_client");
          }
          return send(200, {
            access_token: newAccess(),
            refresh_token: newRefresh(),
            expires_in: ttl,
            token_type: "bearer",
            ...(opts.refreshTtl ? { refresh_token_expires_in: opts.refreshTtl } : {}),
          });
        }
        if (form.grant_type === "refresh_token") {
          if (!refresh.has(form.refresh_token ?? "")) return reject("invalid_grant");
          refresh.delete(form.refresh_token!); // rotation: the old one dies
          return send(200, { access_token: newAccess("renewed"), refresh_token: newRefresh(), expires_in: ttl, token_type: "bearer" });
        }
        if (form.grant_type === "fb_exchange_token") {
          if (!secretGiven) return reject("invalid_client");
          if (!access.has(form.fb_exchange_token ?? "")) return reject("invalid_grant");
          return send(200, { access_token: newAccess("longlived"), expires_in: 5184000, token_type: "bearer" });
        }
        return reject("unsupported_grant_type");
      });
      return;
    }
    send(404, {});
  });

  await new Promise<void>((resolve) => server.listen(0, resolve));
  port = (server.address() as AddressInfo).port;

  return {
    port,
    tokenRequests,
    authorizeRequests,
    ordersRequests,
    mode,
    async authorize(authorizeUrl) {
      const u = new URL(authorizeUrl);
      const p = u.searchParams;
      authorizeRequests.push(p);
      const redirectUri = p.get("redirect_uri") ?? "";
      const state = p.get("state") ?? "";
      if (p.get("client_id") !== opts.clientId || p.get("response_type") !== "code") return { status: 400, body: "bad authorize request" };
      const code = `TEST_TOKEN_code_${++counter}_${randomBytes(4).toString("hex")}`;
      codes.set(code, { redirectUri, challenge: p.get("code_challenge") ?? undefined, used: false });
      const sentState = mode.callback === "badstate" ? `${state}x` : state;
      if (redirectUri.startsWith("urn:")) return { status: 200, body: code };
      const target = new URL(redirectUri);
      if (mode.callback === "deny") {
        target.searchParams.set("error", "access_denied");
      } else {
        target.searchParams.set("code", code);
      }
      target.searchParams.set("state", sentState);
      return { status: 302, location: target.toString() };
    },
    revokeRefreshTokens: () => refresh.clear(),
    validAccessTokens: () => [...access],
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
