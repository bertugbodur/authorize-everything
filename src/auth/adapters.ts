import type { Recipe } from "../recipes/schema.js";
import { getInspectQuirk, getRefreshQuirk } from "./quirks/registry.js";

/**
 * Auth adapters for the "static credential" methods (handoff §3): api_key, bearer, basic, manual_token.
 * An adapter says which secret fields it needs and how they are attached to a request.
 * OAuth methods arrive in Phase 3.
 */

export type AuthMethod = Recipe["auth"]["methods"][number];

export interface FieldSpec {
  name: string;
  label: string;
  help?: string;
  /** Shown as a masked input. Client IDs are not secret, so they are shown as plain text. */
  secret?: boolean;
  optional?: boolean;
}

export interface AppliedAuth {
  headers: Record<string, string>;
  query: Record<string, string>;
}

export const SUPPORTED_AUTH_TYPES = ["api_key", "bearer", "basic", "manual_token", "oauth2_code"] as const;

/**
 * A method is usable only if its type is implemented AND every quirk it names is implemented.
 * A `quirk` on a method must be an implemented token-inspection quirk, and only manual tokens use one.
 */
export function isSupported(method: AuthMethod): boolean {
  if (!(SUPPORTED_AUTH_TYPES as readonly string[]).includes(method.type)) return false;
  if (method.quirk && !(method.type === "manual_token" && getInspectQuirk(method.quirk))) return false;
  if (method.type === "oauth2_code" && method.refresh && !getRefreshQuirk(method.refresh)) return false;
  return true;
}

export function fieldsFor(method: AuthMethod): FieldSpec[] {
  switch (method.type) {
    case "api_key":
      return [{ name: "api_key", label: "API key" }];
    case "bearer":
      return [{ name: "token", label: "Bearer token" }];
    case "manual_token":
      return [{ name: "token", label: "Access token" }];
    case "oauth2_code":
      return [
        { name: "client_id", label: "Client ID (app ID)", help: "From your own developer app at the provider.", secret: false },
        {
          name: "client_secret",
          label: "Client secret (app secret)",
          help: method.pkce ? "Optional: this provider supports PKCE, so a secret is not required." : undefined,
          optional: method.pkce === true,
        },
      ];
    case "basic":
      return [
        { name: "key_id", label: "API key ID", help: "The key's ID or client ID. Not your account username." },
        { name: "key_secret", label: "API key secret", help: "The key's secret. Never your account password." },
      ];
    default:
      throw new Error(`auth type "${method.type}" is not supported yet`);
  }
}

/** Printable ASCII without spaces: safe in headers and query strings (no CR/LF injection). */
const SECRET_RE = /^[\x21-\x7e]+$/;

export function validateSecretValue(field: FieldSpec, value: string): string | null {
  if (value.length === 0 && field.optional) return null;
  if (value.length === 0) return `${field.label} is required`;
  if (!SECRET_RE.test(value)) return `${field.label} must be a single token without spaces or special characters`;
  return null;
}

export function applyAuth(method: AuthMethod, secrets: Record<string, string>): AppliedAuth {
  const need = (name: string): string => {
    const v = secrets[name];
    if (!v) throw new Error(`missing secret "${name}"`);
    return v;
  };
  switch (method.type) {
    case "api_key":
      return method.in === "header"
        ? { headers: { [method.name]: need("api_key") }, query: {} }
        : { headers: {}, query: { [method.name]: need("api_key") } };
    case "bearer":
    case "manual_token":
      return { headers: { authorization: `Bearer ${need("token")}` }, query: {} };
    case "oauth2_code":
      // After sign-in the access token is sent like any bearer token.
      return { headers: { authorization: `Bearer ${need("access_token")}` }, query: {} };
    case "basic": {
      const id = need("key_id");
      if (id.includes(":")) throw new Error("the key ID must not contain a colon");
      const raw = Buffer.from(`${id}:${need("key_secret")}`, "utf8").toString("base64");
      return { headers: { authorization: `Basic ${raw}` }, query: {} };
    }
    default:
      throw new Error(`auth type "${method.type}" is not supported yet`);
  }
}
