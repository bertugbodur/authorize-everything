import { SELF_RENEWING, type QuirkName } from "../auth/quirks/names.js";
import { createRedactor, type Redactor } from "../policy/redact.js";
import { FileBackend, KeyringBackend, type SecretBackend } from "./backend.js";
import {
  accountName,
  assertApp,
  assertField,
  assertProfile,
  DEFAULT_PROFILE,
  last4Hint,
  MAX_SECRET_LENGTH,
  VaultError,
} from "./names.js";
import { aeHome } from "./paths.js";
import { MetadataStore, type ConnectionRecord } from "./store.js";

export interface SaveConnectionInput {
  app: string;
  profile?: string;
  authMethod: string;
  authType: string;
  hosts: string[];
  scopes: string[];
  writeEnabled?: boolean;
  expiresAt?: Date | null;
  revokeUrl?: string;
  refreshStrategy?: string;
  refreshExpiresAt?: Date | null;
  /** field name -> secret value. Values go to the backend only, never to metadata. */
  secrets: Record<string, string>;
}

export interface ConnectionStatus {
  /** The access token is past its expiry. For renewable connections see needsRefresh instead. */
  expired: boolean;
  renewable: boolean;
  /** Renewable and the access token is expired or about to be: renew before the next call. */
  needsRefresh: boolean;
  /** Whole days left (floor), null when the connection does not expire. */
  daysLeft: number | null;
  expiresSoon: boolean;
  missingFields: string[];
}

export const EXPIRY_WARNING_DAYS = 7;
/** Renew an access token this long before it dies. */
export const REFRESH_MARGIN_MS = 5 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface VaultOptions {
  backend: SecretBackend;
  home?: string;
  now?: () => Date;
}

export class Vault {
  readonly backend: SecretBackend;
  readonly store: MetadataStore;
  private readonly now: () => Date;

  constructor(opts: VaultOptions) {
    this.backend = opts.backend;
    this.store = new MetadataStore(opts.home ?? aeHome());
    this.now = opts.now ?? (() => new Date());
  }

  /** Saves secrets (one keychain entry each) and then the metadata. Rolls back on failure. */
  async saveConnection(input: SaveConnectionInput): Promise<ConnectionRecord> {
    const app = assertApp(input.app);
    const profile = assertProfile(input.profile ?? DEFAULT_PROFILE);
    const fieldNames = Object.keys(input.secrets);
    if (fieldNames.length === 0) throw new VaultError("invalid_name", "a connection needs at least one secret");
    // Validate everything before touching the keychain.
    for (const f of fieldNames) {
      assertField(f);
      const value = input.secrets[f]!;
      if (value.length === 0) throw new VaultError("invalid_name", `secret "${f}" is empty`);
      if (value.length > MAX_SECRET_LENGTH) {
        throw new VaultError(
          "too_large",
          `secret "${f}" is ${value.length} characters; the limit is ${MAX_SECRET_LENGTH} (Windows Credential Manager)`,
        );
      }
    }

    const existing = await this.store.read();
    const previous = existing.find((c) => c.app === app && c.profile === profile);

    // Remember what is there now so a failure can put it back.
    const before = new Map<string, string | null>();
    for (const f of fieldNames) before.set(f, await this.backend.get(accountName(app, profile, f)));
    /** Puts the old values back. Returns false if even that failed. */
    const restore = async (): Promise<boolean> => {
      let clean = true;
      for (const [f, old] of before) {
        const account = accountName(app, profile, f);
        try {
          await (old === null ? this.backend.delete(account) : this.backend.set(account, old));
        } catch {
          clean = false;
        }
      }
      return clean;
    };
    const failWith = async (err: unknown): Promise<never> => {
      if (await restore()) throw err;
      throw new VaultError(
        "backend_failed",
        `${(err as Error).message}; the previous secrets could not be restored, so reconnect ${app}:${profile}`,
      );
    };
    try {
      for (const f of fieldNames) await this.backend.set(accountName(app, profile, f), input.secrets[f]!);
    } catch (err) {
      return failWith(err);
    }

    const nowIso = this.now().toISOString();
    const record: ConnectionRecord = {
      app,
      profile,
      auth_method: input.authMethod,
      auth_type: input.authType,
      hosts: input.hosts,
      scopes: input.scopes,
      write_enabled: input.writeEnabled ?? false,
      created_at: previous?.created_at ?? nowIso,
      expires_at: input.expiresAt ? input.expiresAt.toISOString() : null,
      last_used_at: previous?.last_used_at ?? null,
      ...(input.revokeUrl ? { revoke_url: input.revokeUrl } : {}),
      ...(input.refreshStrategy ? { refresh_strategy: input.refreshStrategy } : {}),
      ...(input.refreshExpiresAt ? { refresh_expires_at: input.refreshExpiresAt.toISOString() } : {}),
      fields: Object.fromEntries(
        fieldNames.map((f) => {
          const hint = last4Hint(input.secrets[f]!);
          return [f, hint ? { last4: hint } : {}];
        }),
      ),
      usage: previous?.usage ?? {},
    };
    try {
      await this.store.write([...existing.filter((c) => c !== previous), record]);
    } catch (err) {
      return failWith(err);
    }
    // Fields that the old record had but the new one dropped must not linger in the keychain.
    if (previous) {
      for (const f of Object.keys(previous.fields)) {
        if (!(f in record.fields)) await this.backend.delete(accountName(app, profile, f)).catch(() => undefined);
      }
    }
    return record;
  }

  async list(): Promise<ConnectionRecord[]> {
    const all = await this.store.read();
    return [...all].sort((a, b) => a.app.localeCompare(b.app) || a.profile.localeCompare(b.profile));
  }

  async get(app: string, profile: string): Promise<ConnectionRecord | undefined> {
    return (await this.store.read()).find((c) => c.app === app && c.profile === profile);
  }

  /**
   * Picks the profile to use. Never guesses: with several profiles and none named it fails
   * and lists them (handoff §8, problem 14).
   */
  async resolveProfile(app: string, profile?: string): Promise<string> {
    assertApp(app);
    const mine = (await this.store.read()).filter((c) => c.app === app);
    if (mine.length === 0) throw new VaultError("not_found", `"${app}" is not connected`);
    if (profile !== undefined) {
      assertProfile(profile);
      if (!mine.some((c) => c.profile === profile)) {
        throw new VaultError("not_found", `"${app}" has no profile "${profile}" (available: ${mine.map((c) => c.profile).join(", ")})`);
      }
      return profile;
    }
    if (mine.length > 1) {
      throw new VaultError("ambiguous_profile", `"${app}" has several profiles; say which one to use: ${mine.map((c) => c.profile).join(", ")}`);
    }
    return mine[0]!.profile;
  }

  async getSecret(app: string, profile: string, field: string): Promise<string | null> {
    return this.backend.get(accountName(app, profile, field));
  }

  /** All secret values of a connection, for building a Redactor. */
  async secretValues(app: string, profile: string): Promise<string[]> {
    const rec = await this.get(app, profile);
    if (!rec) return [];
    const values: string[] = [];
    for (const f of Object.keys(rec.fields)) {
      const v = await this.getSecret(app, profile, f);
      if (v) values.push(v);
    }
    return values;
  }

  async redactorFor(app: string, profile: string): Promise<Redactor> {
    return createRedactor(await this.secretValues(app, profile));
  }

  async status(rec: ConnectionRecord): Promise<ConnectionStatus> {
    const missingFields: string[] = [];
    for (const f of Object.keys(rec.fields)) {
      if ((await this.backend.get(accountName(rec.app, rec.profile, f))) === null) missingFields.push(f);
    }
    const renewable = Boolean(rec.refresh_strategy);
    const nowMs = this.now().getTime();
    let daysLeft: number | null = null;
    let expired = false;
    let needsRefresh = false;
    // The date that matters for the user: when the access token dies, or, for a renewable
    // connection, when the refresh token dies (if the provider told us). Otherwise it renews itself.
    let deadline: string | null | undefined = rec.expires_at;
    if (renewable) {
      const margin = SELF_RENEWING[rec.refresh_strategy as QuirkName]?.marginMs ?? REFRESH_MARGIN_MS;
      needsRefresh = rec.expires_at !== null && Date.parse(rec.expires_at) - nowMs <= margin;
      deadline = rec.refresh_expires_at ?? null;
    }
    if (deadline) {
      const ms = Date.parse(deadline) - nowMs;
      expired = ms <= 0;
      daysLeft = expired ? 0 : Math.floor(ms / DAY_MS);
    }
    return {
      expired,
      renewable,
      needsRefresh: needsRefresh && !expired,
      daysLeft,
      expiresSoon: !expired && daysLeft !== null && daysLeft < EXPIRY_WARNING_DAYS,
      missingFields,
    };
  }

  /**
   * Replaces some secrets of an existing connection (a renewed access token, a rotated refresh token)
   * and its expiry dates, leaving the other fields (client id/secret) alone. Restores on failure.
   */
  async updateTokens(
    app: string,
    profile: string,
    change: { secrets: Record<string, string>; expiresAt: Date | null; refreshExpiresAt?: Date | null },
  ): Promise<ConnectionRecord> {
    const all = await this.store.read();
    const rec = all.find((c) => c.app === app && c.profile === profile);
    if (!rec) throw new VaultError("not_found", `no connection "${app}:${profile}"`);
    const names = Object.keys(change.secrets);
    for (const f of names) {
      assertField(f);
      const value = change.secrets[f]!;
      if (value.length === 0 || value.length > MAX_SECRET_LENGTH) {
        throw new VaultError("too_large", `secret "${f}" must be 1 to ${MAX_SECRET_LENGTH} characters`);
      }
    }
    const before = new Map<string, string | null>();
    for (const f of names) before.set(f, await this.backend.get(accountName(app, profile, f)));
    const rollback = async () => {
      for (const [f, old] of before) {
        const account = accountName(app, profile, f);
        await (old === null ? this.backend.delete(account) : this.backend.set(account, old)).catch(() => undefined);
      }
    };
    try {
      for (const f of names) await this.backend.set(accountName(app, profile, f), change.secrets[f]!);
      for (const f of names) {
        const hint = last4Hint(change.secrets[f]!);
        rec.fields[f] = hint ? { last4: hint } : {};
      }
      rec.expires_at = change.expiresAt ? change.expiresAt.toISOString() : null;
      if (change.refreshExpiresAt !== undefined) {
        rec.refresh_expires_at = change.refreshExpiresAt ? change.refreshExpiresAt.toISOString() : null;
      }
      await this.store.write(all);
    } catch (err) {
      await rollback();
      throw err;
    }
    return rec;
  }

  /** Local usage counter (powers /permissions-audit later). Stores operation ids, never data. */
  async recordUse(app: string, profile: string, operationId: string): Promise<void> {
    const all = await this.store.read();
    const rec = all.find((c) => c.app === app && c.profile === profile);
    if (!rec) return;
    const at = this.now().toISOString();
    const entry = rec.usage[operationId] ?? { count: 0, last_at: at };
    rec.usage[operationId] = { count: entry.count + 1, last_at: at };
    rec.last_used_at = at;
    await this.store.write(all);
  }

  /**
   * Removes the secrets, then the metadata (which includes the usage counters).
   * If a secret cannot be deleted the metadata stays, so the user can retry.
   */
  async disconnect(app: string, profile: string): Promise<{ record: ConnectionRecord; deletedFields: string[] }> {
    const all = await this.store.read();
    const rec = all.find((c) => c.app === app && c.profile === profile);
    if (!rec) throw new VaultError("not_found", `no connection "${app}:${profile}"`);
    const deletedFields: string[] = [];
    for (const f of Object.keys(rec.fields)) {
      if (await this.backend.delete(accountName(app, profile, f))) deletedFields.push(f);
    }
    await this.store.write(all.filter((c) => c !== rec));
    return { record: rec, deletedFields };
  }
}

export class VaultUnavailableError extends VaultError {
  constructor(reason: string) {
    super(
      "unavailable",
      `The OS keychain is not available (${reason}). Refusing to store secrets without it. ` +
        `If you accept the risk, re-run with --insecure-file-store (secrets go to a plain file in ${aeHome()}).`,
    );
  }
}

export interface OpenVaultOptions {
  insecureFileStore?: boolean;
  home?: string;
  now?: () => Date;
  /** Replaces the OS keychain backend (tests). */
  keyring?: KeyringBackend;
  /** Called with a warning when the insecure store is in use. */
  warn?: (message: string) => void;
}

/** Opens the vault on the OS keychain. Without a working keychain it refuses unless opted in. */
export async function openVault(opts: OpenVaultOptions = {}): Promise<Vault> {
  const home = opts.home ?? aeHome();
  const keyring = opts.keyring ?? new KeyringBackend();
  const problem = await keyring.probe();
  if (problem === null) return new Vault({ backend: keyring, home, now: opts.now });
  if (!opts.insecureFileStore) throw new VaultUnavailableError(problem);
  const backend = new FileBackend(home);
  opts.warn?.(`WARNING: no OS keychain (${problem}). Secrets are stored in ${backend.path}, readable by anything running as you.`);
  return new Vault({ backend, home, now: opts.now });
}
