import type { Recipe } from "./recipes/schema.js";
import type { ConnectionRecord } from "./vault/store.js";

/**
 * `ae audit` (handoff §6.3): compares the permissions each connection was given with what was
 * actually used. Usage counters are local and keep, per operation, the call count and the time of
 * the LAST call, so "used in the last N days" means "last called within N days".
 */

export const DEFAULT_WINDOW_DAYS = 30;
const DAY_MS = 86_400_000;

export interface AuditFinding {
  level: "info" | "advice";
  text: string;
}

export interface AuditEntry {
  app: string;
  profile: string;
  write_enabled: boolean;
  granted: string[];
  used_scopes: string[];
  unused_scopes: string[];
  unused_write_scopes: string[];
  operations_used: { id: string; count: number; last_at: string; write: boolean }[];
  never_used: boolean;
  recipe_found: boolean;
  revoke_url?: string;
  findings: AuditFinding[];
}

export function auditConnection(rec: ConnectionRecord, recipe: Recipe | undefined, now: Date, days = DEFAULT_WINDOW_DAYS): AuditEntry {
  const cutoff = now.getTime() - days * DAY_MS;
  const ops = new Map((recipe?.operations ?? []).map((o) => [o.id, o]));
  const writeScopes = new Set((recipe?.scopes ?? []).filter((s) => s.write).map((s) => s.name));

  const recent = Object.entries(rec.usage)
    .filter(([, u]) => Date.parse(u.last_at) >= cutoff)
    .map(([id, u]) => ({ id, count: u.count, last_at: u.last_at, write: ops.get(id)?.write === true }))
    .sort((a, b) => a.id.localeCompare(b.id));

  const used = new Set<string>();
  for (const u of recent) for (const s of ops.get(u.id)?.scopes ?? []) used.add(s);

  const granted = [...rec.scopes];
  const unused = granted.filter((s) => !used.has(s));
  const unusedWrite = unused.filter((s) => writeScopes.has(s));
  const findings: AuditFinding[] = [];

  if (!recipe) {
    findings.push({ level: "info", text: "The recipe for this app was not found, so permissions cannot be matched with operations." });
  }
  if (recent.length === 0) {
    findings.push({ level: "advice", text: `Nothing was called in the last ${days} days. Consider disconnecting it if you no longer use it.` });
  }
  for (const s of unusedWrite) {
    findings.push({ level: "advice", text: `The permission "${s}" can change things and was not needed in the last ${days} days. Consider revoking it.` });
  }
  if (rec.write_enabled && !recent.some((u) => u.write)) {
    findings.push({ level: "advice", text: `Write access is switched on, but no write operation ran in the last ${days} days. Consider reconnecting without write permissions.` });
  }
  const unusedRead = unused.filter((s) => !writeScopes.has(s));
  if (recipe && unusedRead.length && recent.length > 0) {
    findings.push({ level: "info", text: `Read permissions not needed by anything called in the last ${days} days: ${unusedRead.join(", ")}.` });
  }
  if (recipe && recent.length > 0) {
    const unattributed = recent.filter((u) => !(ops.get(u.id)?.scopes ?? []).length).length;
    if (unattributed) findings.push({ level: "info", text: `${unattributed} operation(s) called do not declare the permission they need, so they cannot be matched with a permission.` });
  }

  return {
    app: rec.app,
    profile: rec.profile,
    write_enabled: rec.write_enabled,
    granted,
    used_scopes: [...used].sort(),
    unused_scopes: unused,
    unused_write_scopes: unusedWrite,
    operations_used: recent,
    never_used: Object.keys(rec.usage).length === 0,
    recipe_found: Boolean(recipe),
    revoke_url: recipe?.revoke_url,
    findings,
  };
}
