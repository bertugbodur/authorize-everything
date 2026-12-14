/**
 * A fake Meta: a fetch replacement that answers like graph.facebook.com / graph.instagram.com.
 * Response shapes follow the documented formats, with made-up ids and values (nothing recorded
 * from a real account). Requests are logged so tests can check where tokens went.
 */
export interface MetaCall {
  url: URL;
  method: string;
  headers: Record<string, string>;
  body: string;
}

export type MetaHandler = (call: MetaCall) => { status?: number; headers?: Record<string, string>; json?: unknown; text?: string } | undefined;

export function fakeMeta(handler: MetaHandler) {
  const calls: MetaCall[] = [];
  const fetchImpl = (async (input: unknown, init?: { method?: string; headers?: Record<string, string>; body?: unknown }) => {
    const url = new URL(String(input));
    const headers = Object.fromEntries(Object.entries(init?.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
    const call: MetaCall = { url, method: init?.method ?? "GET", headers, body: init?.body === undefined ? "" : String(init.body) };
    calls.push(call);
    const out = handler(call) ?? { status: 404, json: { error: { message: "Unknown path", type: "GraphMethodException", code: 100 } } };
    const body = out.text ?? JSON.stringify(out.json ?? {});
    return new Response(body, { status: out.status ?? 200, headers: { "content-type": "application/json", ...(out.headers ?? {}) } });
  }) as never;
  return { fetchImpl, calls };
}

/** Anonymized shape of GET /debug_token for a never-expiring system user token. */
export const DEBUG_SYSTEM_USER = {
  data: {
    app_id: "100000000000001",
    type: "SYSTEM_USER",
    application: "Example App",
    data_access_expires_at: 0,
    expires_at: 0,
    is_valid: true,
    issued_at: 1790000000,
    scopes: ["instagram_basic", "instagram_manage_insights", "pages_show_list", "instagram_content_publish"],
    user_id: "100000000000002",
  },
};
