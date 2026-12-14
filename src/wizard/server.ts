import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { fieldsFor, isSupported } from "../auth/adapters.js";
import { DEFAULT_CALLBACK_PORT } from "../auth/oauth.js";
import { connectApp, ConnectError, type ConnectResult } from "../connect/connect.js";
import { beginOAuth, completeOAuth, parsePastedCode, stateMatches, type OAuthSession } from "../connect/oauth-connect.js";
import type { RequestJsonOptions } from "../policy/request.js";
import { isValidPathValue, pathPlaceholders } from "../recipes/request-builder.js";
import type { Recipe } from "../recipes/schema.js";
import type { Vault } from "../vault/vault.js";
import { startCallbackServer, type CallbackServer } from "./callback.js";
import { assertProfile } from "../vault/names.js";
import { PAGE_CSP, renderAuthorize, renderForm, renderMessage, renderSuccess, type FormValues, type PageContext } from "./page.js";

/**
 * Local setup wizard (handoff §5.1). A temporary web page on 127.0.0.1 where secrets are typed.
 * They go from the browser to this process to the keychain, and never through Claude's chat.
 *  - random port (or --port), random one-time URL token, closes after 10 minutes
 *  - binds to 127.0.0.1 only, checks Host (DNS rebinding) and Origin (cross-site posts)
 */

export const WIZARD_TTL_MS = 10 * 60 * 1000;
const MAX_BODY_BYTES = 32 * 1024;

export type WizardResult =
  | ({ status: "connected" } & ConnectResult)
  | { status: "timeout" }
  | { status: "closed" };

export interface WizardOptions {
  recipe: Recipe;
  vault: Vault;
  profile?: string;
  /** 0 = pick a random free port. */
  port?: number;
  ttlMs?: number;
  /** Only for `type: local` test recipes. */
  localPort?: number;
  /** Port of the OAuth loopback callback. Default: the recipe's port, else 53682. 0 = random (tests). */
  callbackPort?: number;
  fetchImpl?: RequestJsonOptions["fetchImpl"];
}

export interface WizardHandle {
  /** The one-time URL to open in the browser. */
  url: string;
  result: Promise<WizardResult>;
  close(): Promise<void>;
}

function sameToken(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export async function startWizard(opts: WizardOptions): Promise<WizardHandle> {
  const { recipe } = opts;
  const token = randomBytes(24).toString("hex");
  const ttl = opts.ttlMs ?? WIZARD_TTL_MS;
  let used = false;
  let busy = false;
  let closed = false;
  let port = 0;
  const deadline = Date.now() + ttl;
  /** What the pages show besides the recipe: where keys are kept, time left, the default profile. */
  const pageCtx = (): PageContext => ({
    storage: { kind: opts.vault.backend.kind, platform: process.platform },
    secondsLeft: Math.max(0, Math.round((deadline - Date.now()) / 1000)),
    profile: opts.profile,
  });

  let session: OAuthSession | undefined;
  let callback: CallbackServer | undefined;
  let finish!: (r: WizardResult) => void;
  const result = new Promise<WizardResult>((resolve) => (finish = resolve));

  const server: Server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) send(res, 500, renderMessage("Something went wrong", "The request could not be processed."));
      else res.end();
    });
  });

  const allowedHosts = () => new Set([`127.0.0.1:${port}`, `localhost:${port}`]);

  function send(res: ServerResponse, status: number, html: string) {
    res.writeHead(status, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "content-security-policy": PAGE_CSP,
    });
    res.end(html);
  }
  const notFound = (res: ServerResponse) => send(res, 404, renderMessage("Not found", "Nothing here."));

  async function readBody(req: IncomingMessage): Promise<string | null> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      total += (chunk as Buffer).length;
      if (total > MAX_BODY_BYTES) return null;
      chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    // DNS rebinding defence: a page on evil.example resolving to 127.0.0.1 sends its own Host.
    if (!allowedHosts().has(String(req.headers.host ?? "").toLowerCase())) {
      return send(res, 403, renderMessage("Forbidden", "Unexpected host."));
    }
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    const [, tok, action, ...more] = url.pathname.split("/");
    if (used || !tok || !sameToken(tok, token) || more.length > 0) return notFound(res);
    const formAction = `/${token}/connect`;

    if (req.method === "GET" && action === "") {
      return send(res, 200, renderForm(recipe, { action: formAction, page: pageCtx() }));
    }
    if (req.method === "POST" && (action === "connect" || action === "code")) {
      const origin = req.headers.origin;
      if (origin === undefined || !allowedOrigins().has(String(origin).toLowerCase())) {
        return send(res, 403, renderMessage("Forbidden", "This form can only be submitted from its own page."));
      }
      if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/x-www-form-urlencoded")) {
        return send(res, 415, renderMessage("Unsupported", "Unexpected content type."));
      }
      const body = await readBody(req);
      if (body === null) return send(res, 413, renderMessage("Too large", "The form is too large."));
      if (busy) return send(res, 409, renderMessage("Busy", "Another submission is in progress."));
      busy = true;
      try {
        const form = new URLSearchParams(body);
        return action === "code" ? await submitCode(res, form, formAction) : await submit(res, form, formAction);
      } finally {
        busy = false;
      }
    }
    return notFound(res);
  }

  const allowedOrigins = () => new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);

  async function submit(res: ServerResponse, form: URLSearchParams, formAction: string) {
    // Put back what is safe to show again. Typed keys are never sent back to the browser.
    const values: FormValues = {
      method: form.get("method") ?? undefined,
      scopes: form.getAll("scope"),
      profile: form.get("profile") ?? undefined,
      expires_on: form.get("expires_on") ?? undefined,
      params: Object.fromEntries([...form.entries()].filter(([k]) => k.startsWith("param__")).map(([k, v]) => [k.slice(7), v])),
      fields: Object.fromEntries(
        recipe.auth.methods.filter(isSupported).flatMap((m) =>
          fieldsFor(m)
            .filter((f) => f.secret === false)
            .map((f) => [`secret__${m.id}__${f.name}`, form.get(`secret__${m.id}__${f.name}`) ?? ""]),
        ),
      ),
    };
    const fail = (message: string) => send(res, 422, renderForm(recipe, { action: formAction, error: message, values, page: pageCtx() }));

    const methodId = form.get("method");
    const method = recipe.auth.methods.find((m) => m.id === methodId);
    if (!method || !isSupported(method)) return fail("Choose a sign-in method.");
    if (form.get("confirm_hosts") !== "on") return fail("Confirm the hosts first.");

    // The profile can be typed on the page; without it the one given on the command line (or "default") is used.
    let profile = opts.profile;
    const typedProfile = (form.get("profile") ?? "").trim();
    if (typedProfile) {
      try {
        assertProfile(typedProfile);
      } catch {
        return fail("The profile name may only use lowercase letters, digits, - and _ (up to 32 characters, starting with a letter or digit).");
      }
      profile = typedProfile;
    }

    const secrets: Record<string, string> = {};
    for (const f of fieldsFor(method)) secrets[f.name] = form.get(`secret__${method.id}__${f.name}`) ?? "";

    const testOp = recipe.test_call ? recipe.operations.find((o) => o.id === recipe.test_call) : undefined;
    const pathParams: Record<string, string> = {};
    for (const p of testOp ? pathPlaceholders(testOp.path) : []) {
      const v = (form.get(`param__${p}`) ?? "").trim();
      if (!isValidPathValue(v)) return fail(`Enter a valid value for {${p}}.`);
      pathParams[p] = v;
    }

    let expiresAt: Date | null = null;
    const expiry = (form.get("expires_on") ?? "").trim();
    if (expiry) {
      const d = /^\d{4}-\d{2}-\d{2}$/.test(expiry) ? new Date(`${expiry}T23:59:59.000Z`) : new Date(NaN);
      if (Number.isNaN(d.getTime()) || d.getTime() <= Date.now() || d.getFullYear() > new Date().getFullYear() + 10) {
        return fail("Enter the expiry as a future date like 2027-02-11, or leave it empty.");
      }
      expiresAt = d;
    }

    if (method.type === "oauth2_code") {
      try {
        const callbackPort = method.redirect === "loopback" ? await ensureCallback(opts.callbackPort ?? method.port ?? DEFAULT_CALLBACK_PORT) : 0;
        session = beginOAuth({
          recipe,
          vault: opts.vault,
          methodId: method.id,
          typed: secrets,
          scopes: form.getAll("scope"),
          approvedHosts: recipe.hosts,
          callbackPort,
          profile,
          pathParams,
          localPort: opts.localPort,
          fetchImpl: opts.fetchImpl,
        });
        return send(
          res,
          200,
          renderAuthorize(recipe, {
            authorizeUrl: session.authorizeUrl,
            manual: method.redirect === "manual_code",
            action: `/${token}/code`,
            scopes: session.scopes,
            page: pageCtx(),
          }),
        );
      } catch (err) {
        return fail(err instanceof Error && (err instanceof ConnectError || /port \d+ is already in use/.test(err.message)) ? err.message : "Could not start the sign-in.");
      }
    }

    try {
      const r = await connectApp({
        recipe,
        vault: opts.vault,
        methodId: method.id,
        secrets,
        scopes: form.getAll("scope"),
        approvedHosts: recipe.hosts,
        profile,
        expiresAt,
        pathParams,
        localPort: opts.localPort,
        fetchImpl: opts.fetchImpl,
      });
      used = true;
      // The last four characters help the user recognise the key, but only when the key is long
      // enough that they give nothing away.
      const typed = secrets.token ?? secrets.api_key ?? secrets.key_secret ?? "";
      send(res, 200, renderSuccess(recipe, { ...r, keyHint: typed.length >= 20 ? typed.slice(-4) : undefined }));
      finish({ status: "connected", ...r });
      setTimeout(() => void close(), 300).unref();
    } catch (err) {
      // ConnectError messages are already redacted. Anything else gets a generic text.
      return fail(err instanceof ConnectError ? err.message : "Could not connect. Nothing was saved.");
    }
  }

  async function ensureCallback(port: number): Promise<number> {
    if (callback) return callback.port;
    callback = await startCallbackServer(port, onCallback, renderMessage);
    return callback.port;
  }

  /** Finishes a sign-in with a code. Returns the page to show; delivers the result on success. */
  async function finishSession(code: string): Promise<{ status: number; html: string }> {
    const current = session;
    if (!current) return { status: 400, html: renderMessage("No sign-in in progress", "Start again from the setup page.") };
    try {
      const r = await completeOAuth(current, code);
      session = undefined;
      used = true;
      finish({ status: "connected", ...r });
      setTimeout(() => void close(), 300).unref();
      return { status: 200, html: renderSuccess(recipe, r) };
    } catch (err) {
      session = undefined; // the code is spent either way
      const msg = err instanceof ConnectError ? err.message : "The sign-in could not be completed. Nothing was saved.";
      return { status: 422, html: renderMessage("Sign-in failed", `${msg} Start again from the setup page.`) };
    }
  }

  /** Called when the provider sends the browser back to http://localhost:<port>/callback. */
  async function onCallback(q: URLSearchParams) {
    // Without a matching state this is not our flow (stale tab, forged link): ignore and keep waiting.
    if (!session || !stateMatches(session, q.get("state"))) {
      return { status: 400, html: renderMessage("Unexpected request", "This sign-in link does not match a sign-in in progress. Nothing was changed.") };
    }
    if (q.get("error")) {
      session = undefined;
      return { status: 200, html: renderMessage("Not allowed", "You did not allow access, so nothing was saved. You can start again from the setup page.") };
    }
    const code = q.get("code");
    if (!code) return { status: 400, html: renderMessage("Unexpected request", "The provider did not send a code.") };
    return finishSession(code);
  }

  async function submitCode(res: ServerResponse, form: URLSearchParams, formAction: string) {
    const current = session;
    if (!current || current.method.redirect !== "manual_code") return send(res, 400, renderMessage("No sign-in in progress", "Start again from the setup page."));
    let code: string;
    try {
      code = parsePastedCode(current, form.get("code") ?? "");
    } catch (err) {
      return send(
        res,
        422,
        renderAuthorize(recipe, {
          authorizeUrl: current.authorizeUrl,
          manual: true,
          action: `/${token}/code`,
          scopes: current.scopes,
          page: pageCtx(),
          error: err instanceof ConnectError ? err.message : "Could not read that code.",
        }),
      );
    }
    void formAction;
    const r = await finishSession(code);
    return send(res, r.status, r.html);
  }

  const timer = setTimeout(() => {
    finish({ status: "timeout" });
    void close();
  }, ttl);

  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    finish({ status: "closed" }); // no-op if a result was already delivered
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await callback?.close();
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", (err: NodeJS.ErrnoException) =>
      reject(
        err.code === "EADDRINUSE"
          ? new Error(`port ${opts.port} is already in use; pick another with --port`)
          : err,
      ),
    );
    // 127.0.0.1 only. Never 0.0.0.0 or ::.
    server.listen(opts.port ?? 0, "127.0.0.1", resolve);
  }).catch((err) => {
    clearTimeout(timer);
    throw err;
  });
  port = (server.address() as AddressInfo).port;

  return { url: `http://127.0.0.1:${port}/${token}/`, result, close };
}
