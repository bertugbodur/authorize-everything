import { requestJson, type RequestJsonOptions } from "../policy/request.js";
import type { Recipe } from "../recipes/schema.js";

/**
 * Official-alternative check (handoff §8 problem 1). There is no API that says "Claude has an official
 * connector for X", so this asks the public MCP registries and shows what it finds as a hint, never as
 * proof. The only things sent are search words taken from the recipe (e.g. "instagram"); no user data,
 * no credentials. A network failure never stops a connection, it only adds a note.
 */

export const REGISTRIES = [
  { name: "MCP Registry", host: "registry.modelcontextprotocol.io", url: (q: string) => `https://registry.modelcontextprotocol.io/v0.1/servers?search=${q}&limit=5` },
  { name: "Anthropic registry", host: "api.anthropic.com", url: (q: string) => `https://api.anthropic.com/mcp-registry/v0/servers?search=${q}&version=latest&limit=5` },
] as const;

export const DIRECTORY_URL = "https://claude.ai/directory";

export interface Alternative {
  source: string;
  name: string;
  title?: string;
  description?: string;
  /** Where the server is hosted, when it says so. Shown so the user can judge who runs it. */
  url?: string;
}

export interface AlternativesResult {
  alternatives: Alternative[];
  notes: string[];
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Registry text is written by strangers: one short plain line, nothing that looks like markup or controls. */
function clean(v: unknown, max: number): string | undefined {
  if (typeof v !== "string") return undefined;
  // eslint-disable-next-line no-control-regex
  const t = v.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g, " ").replace(/[<>`]/g, "").replace(/\s+/g, " ").trim();
  return t ? (t.length > max ? `${t.slice(0, max - 1)}…` : t) : undefined;
}

function httpsUrl(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  try {
    const u = new URL(v);
    return u.protocol === "https:" && !u.username && !u.password ? `${u.origin}${u.pathname}`.slice(0, 200) : undefined;
  } catch {
    return undefined;
  }
}

export function parseRegistry(source: string, data: unknown): Alternative[] {
  if (!isObj(data) || !Array.isArray(data.servers)) return [];
  const out: Alternative[] = [];
  for (const item of data.servers.slice(0, 20)) {
    const s = isObj(item) && isObj(item.server) ? item.server : isObj(item) ? item : null;
    const name = s ? clean(s.name, 120) : undefined;
    if (!s || !name) continue;
    const remote = Array.isArray(s.remotes) && isObj(s.remotes[0]) ? httpsUrl(s.remotes[0].url) : undefined;
    out.push({
      source,
      name,
      title: clean(s.title, 80),
      description: clean(s.description, 200),
      url: remote ?? httpsUrl(s.websiteUrl),
    });
  }
  return out.slice(0, 5);
}

/** Search words: the recipe's own list, else its id split into words. */
export function searchTerms(recipe: Recipe): string[] {
  const own = recipe.official_alternatives?.registry_search;
  const terms = own && own.length ? own : recipe.id.split(/[-_]/).filter((w) => w.length > 2);
  return [...new Set(terms.map((t) => t.toLowerCase().slice(0, 40)))].slice(0, 4);
}

export interface FindOptions {
  fetchImpl?: RequestJsonOptions["fetchImpl"];
  timeoutMs?: number;
}

export async function findOfficialAlternatives(recipe: Recipe, opts: FindOptions = {}): Promise<AlternativesResult> {
  const terms = searchTerms(recipe);
  const seen = new Set<string>();
  const alternatives: Alternative[] = [];
  const notes: string[] = [];

  const jobs = REGISTRIES.flatMap((reg) => terms.map((term) => ({ reg, term })));
  const results = await Promise.all(
    jobs.map(async ({ reg, term }) => {
      try {
        const res = await requestJson({
          url: reg.url(encodeURIComponent(term)),
          allowedHosts: [reg.host],
          timeoutMs: opts.timeoutMs ?? 5000,
          maxBytes: 512 * 1024,
          fetchImpl: opts.fetchImpl,
        });
        return { reg, items: parseRegistry(reg.name, res.data), failed: false };
      } catch {
        return { reg, items: [] as Alternative[], failed: true };
      }
    }),
  );
  const failedRegistries = new Set<string>();
  for (const r of results) {
    if (r.failed) failedRegistries.add(r.reg.name);
    for (const a of r.items) {
      const key = `${a.source}\u0000${a.name}`;
      if (!seen.has(key)) {
        seen.add(key);
        alternatives.push(a);
      }
    }
  }
  for (const name of failedRegistries) notes.push(`${name} could not be reached, so it was not checked.`);
  return { alternatives: alternatives.slice(0, 8), notes };
}
