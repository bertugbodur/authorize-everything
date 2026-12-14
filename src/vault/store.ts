import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { VaultError } from "./names.js";

/**
 * Non-secret connection metadata (connections.json). It never contains secret values:
 * only field NAMES, an optional last-4 hint, scopes, dates and local usage counters.
 */

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/);

export const connectionRecordSchema = z.strictObject({
  app: z.string(),
  profile: z.string(),
  auth_method: z.string(),
  auth_type: z.string(),
  hosts: z.array(z.string()).min(1),
  scopes: z.array(z.string()),
  write_enabled: z.boolean(),
  created_at: isoDate,
  expires_at: isoDate.nullable(),
  last_used_at: isoDate.nullable(),
  revoke_url: z.string().startsWith("https://").optional(),
  /** Quirk name that renews the access token (e.g. oauth2_standard_refresh). Absent = not renewable. */
  refresh_strategy: z.string().optional(),
  /** When the refresh token itself stops working, if the provider says so. */
  refresh_expires_at: isoDate.nullable().optional(),
  fields: z.record(z.string(), z.strictObject({ last4: z.string().length(4).optional() })),
  usage: z.record(z.string(), z.strictObject({ count: z.number().int().nonnegative(), last_at: isoDate })),
});
export type ConnectionRecord = z.infer<typeof connectionRecordSchema>;

const fileSchema = z.strictObject({ version: z.literal(1), connections: z.array(connectionRecordSchema) });

export class MetadataStore {
  readonly path: string;
  constructor(home: string) {
    this.path = join(home, "connections.json");
  }

  async read(): Promise<ConnectionRecord[]> {
    let text: string;
    try {
      text = await readFile(this.path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    try {
      return fileSchema.parse(JSON.parse(text)).connections;
    } catch {
      // Never reset silently: the user may have connections we would forget.
      throw new VaultError("corrupt_metadata", `${this.path} is unreadable or has an unexpected format; fix or remove it by hand`);
    }
  }

  async write(connections: ConnectionRecord[]): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const tmp = `${this.path}.${randomBytes(4).toString("hex")}.tmp`;
    await writeFile(tmp, JSON.stringify({ version: 1, connections }, null, 2), { mode: 0o600 });
    await rename(tmp, this.path);
  }
}
