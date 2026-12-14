import { Entry } from "@napi-rs/keyring";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { SERVICE, VaultError } from "./names.js";

/** A place that stores one secret per account name. Never enumerates, never logs values. */
export interface SecretBackend {
  readonly kind: "keyring" | "file" | "memory";
  get(account: string): Promise<string | null>;
  set(account: string, value: string): Promise<void>;
  /** Resolves true if something was deleted, false if there was nothing. */
  delete(account: string): Promise<boolean>;
}

function backendFailure(action: string, err: unknown): VaultError {
  // Keychain errors describe the failure, not the value. Keep the first line only.
  const first = String((err as Error)?.message ?? err).split("\n")[0]!.slice(0, 200);
  return new VaultError("backend_failed", `could not ${action} in the OS keychain: ${first}`);
}

export class KeyringBackend implements SecretBackend {
  readonly kind = "keyring" as const;
  constructor(private readonly service = SERVICE) {}

  async get(account: string) {
    try {
      return new Entry(this.service, account).getPassword();
    } catch (err) {
      throw backendFailure("read a secret", err);
    }
  }
  async set(account: string, value: string) {
    try {
      new Entry(this.service, account).setPassword(value);
    } catch (err) {
      throw backendFailure("save a secret", err);
    }
  }
  async delete(account: string) {
    try {
      return new Entry(this.service, account).deletePassword();
    } catch (err) {
      throw backendFailure("delete a secret", err);
    }
  }

  /** Writes, reads and deletes a throwaway entry. Returns null when the keychain works. */
  async probe(): Promise<string | null> {
    const account = `__probe__/${randomBytes(6).toString("hex")}`;
    try {
      await this.set(account, "probe");
      const back = await this.get(account);
      await this.delete(account);
      return back === "probe" ? null : "the keychain did not return the value that was written";
    } catch (err) {
      return (err as Error).message;
    }
  }
}

/** For tests only. */
export class MemoryBackend implements SecretBackend {
  readonly kind = "memory" as const;
  readonly store = new Map<string, string>();
  async get(account: string) {
    return this.store.get(account) ?? null;
  }
  async set(account: string, value: string) {
    this.store.set(account, value);
  }
  async delete(account: string) {
    return this.store.delete(account);
  }
}

/**
 * Opt-in fallback (--insecure-file-store): secrets in a plain JSON file, mode 600 on POSIX.
 * On Windows the mode bits do nothing, so this stays an explicit, warned choice.
 */
export class FileBackend implements SecretBackend {
  readonly kind = "file" as const;
  readonly path: string;
  constructor(home: string) {
    this.path = join(home, "secrets.json");
  }

  private async load(): Promise<Record<string, string>> {
    try {
      const parsed: unknown = JSON.parse(await readFile(this.path, "utf8"));
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
      return parsed as Record<string, string>;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw new VaultError("corrupt_metadata", `the insecure secret file is unreadable: ${this.path}`);
    }
  }
  private async save(data: Record<string, string>) {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const tmp = `${this.path}.${randomBytes(4).toString("hex")}.tmp`;
    await writeFile(tmp, JSON.stringify(data), { mode: 0o600 });
    await chmod(tmp, 0o600).catch(() => undefined);
    await rename(tmp, this.path);
  }
  async get(account: string) {
    return (await this.load())[account] ?? null;
  }
  async set(account: string, value: string) {
    const data = await this.load();
    data[account] = value;
    await this.save(data);
  }
  async delete(account: string) {
    const data = await this.load();
    if (!(account in data)) return false;
    delete data[account];
    await this.save(data);
    return true;
  }
}
