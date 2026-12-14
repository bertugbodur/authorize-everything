import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { PAGE_CSP } from "./page.js";

/**
 * Loopback OAuth callback listener (handoff §8 problem 3): http://localhost:<port>/callback.
 * The port is fixed per recipe because providers match the redirect URI exactly.
 * It accepts GET /callback on Host localhost/127.0.0.1 and nothing else. The caller must
 * check the `state` parameter before trusting anything in the query.
 */

export interface CallbackReply {
  status: number;
  html: string;
}

export interface CallbackServer {
  port: number;
  close(): Promise<void>;
}

const HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "content-security-policy": PAGE_CSP,
};

export async function startCallbackServer(
  port: number,
  onCallback: (query: URLSearchParams) => Promise<CallbackReply>,
  plain: (title: string, message: string) => string,
): Promise<CallbackServer> {
  let actualPort = port;
  const hostOk = (host: string | undefined) => {
    const h = String(host ?? "").toLowerCase();
    return h === `localhost:${actualPort}` || h === `127.0.0.1:${actualPort}` || h === `[::1]:${actualPort}`;
  };

  const handler: Parameters<typeof createServer>[1] = (req, res) => {
    const reply = (status: number, html: string) => {
      res.writeHead(status, HEADERS);
      res.end(html);
    };
    if (!hostOk(req.headers.host)) return reply(403, plain("Forbidden", "Unexpected host."));
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${actualPort}`);
    if (req.method !== "GET" || url.pathname !== "/callback") return reply(404, plain("Not found", "Nothing here."));
    onCallback(url.searchParams).then(
      (r) => reply(r.status, r.html),
      () => reply(500, plain("Something went wrong", "The sign-in could not be completed. Nothing was saved.")),
    );
  };

  const v4: Server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    v4.once("error", (err: NodeJS.ErrnoException) =>
      reject(err.code === "EADDRINUSE" ? new Error(`port ${port} is already in use; free it or pick another with --callback-port`) : err),
    );
    // Loopback only. Never 0.0.0.0.
    v4.listen(port, "127.0.0.1", resolve);
  });
  actualPort = (v4.address() as AddressInfo).port;

  // Browsers resolve "localhost" to ::1 first on some systems. Listen there too, best effort.
  const v6: Server = createServer(handler);
  const v6Up = await new Promise<boolean>((resolve) => {
    v6.once("error", () => resolve(false));
    v6.listen(actualPort, "::1", () => resolve(true));
  });

  return {
    port: actualPort,
    async close() {
      for (const s of v6Up ? [v4, v6] : [v4]) {
        s.closeAllConnections();
        await new Promise<void>((resolve) => s.close(() => resolve()));
      }
    },
  };
}
