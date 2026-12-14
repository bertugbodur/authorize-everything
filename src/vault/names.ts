/** Validation of the three parts of a vault key: <recipe-id>/<profile>/<field>. */

export const SERVICE = "authorize-everything";
export const DEFAULT_PROFILE = "default";

/** Windows Credential Manager stores at most 2560 bytes (UTF-16), i.e. 1280 UTF-16 code units. Verified empirically. */
export const MAX_SECRET_LENGTH = 1280;

const APP_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const PROFILE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const FIELD_RE = /^[a-z][a-z0-9_]{0,31}$/;

export class VaultError extends Error {
  constructor(
    readonly code:
      | "invalid_name"
      | "too_large"
      | "unavailable"
      | "not_found"
      | "ambiguous_profile"
      | "backend_failed"
      | "corrupt_metadata"
      | "duplicate",
    message: string,
  ) {
    super(message);
    this.name = "VaultError";
  }
}

function check(re: RegExp, kind: string, value: string): string {
  if (!re.test(value)) throw new VaultError("invalid_name", `invalid ${kind} "${value}"`);
  return value;
}
export const assertApp = (v: string) => check(APP_RE, "app id", v);
export const assertProfile = (v: string) => check(PROFILE_RE, "profile name", v);
export const assertField = (v: string) => check(FIELD_RE, "field name", v);

/** The account part of the keychain entry. Full key name: authorize-everything/<account>. */
export function accountName(app: string, profile: string, field: string): string {
  return `${assertApp(app)}/${assertProfile(profile)}/${assertField(field)}`;
}

/** Parses "instagram" or "instagram:brand-a". */
export function parseConnectionRef(ref: string): { app: string; profile?: string } {
  const [app, profile, ...rest] = ref.split(":");
  if (!app || rest.length > 0 || profile === "") throw new VaultError("invalid_name", `invalid connection "${ref}" (use app or app:profile)`);
  return profile === undefined ? { app: assertApp(app) } : { app: assertApp(app), profile: assertProfile(profile) };
}

/** Shows the last 4 characters only for long secrets; short ones are fully hidden. */
export function last4Hint(secret: string): string | undefined {
  return secret.length >= 16 ? secret.slice(-4) : undefined;
}
