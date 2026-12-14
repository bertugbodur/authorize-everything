import type { Recipe } from "./schema.js";

type Operation = Recipe["operations"][number];

export class RequestBuildError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RequestBuildError";
  }
}

const PLACEHOLDER = /\{([a-z_][a-z0-9_]*)\}/gi;
const PATH_VALUE = /^[A-Za-z0-9_.:-]{1,100}$/;

/** Names of the {placeholders} in an operation path. */
export function pathPlaceholders(path: string): string[] {
  return [...new Set([...path.matchAll(PLACEHOLDER)].map((m) => m[1]!))];
}

export function isValidPathValue(value: string): boolean {
  return PATH_VALUE.test(value) && value !== "." && value !== "..";
}

export interface BuiltRequest {
  url: string;
  method: Operation["method"];
  /** The only host this request may go to. */
  host: string;
}

/**
 * Turns a recipe operation into a URL. The host always comes from the recipe (first listed host),
 * never from user input; the path is relative and was validated by the schema.
 * Convention: when the recipe has api_version, it is the first path segment (/v25.0/...).
 * Local (test) recipes need a port and use plain http on localhost.
 */
export function buildOperationRequest(
  recipe: Recipe,
  op: Operation,
  input: { pathParams?: Record<string, string>; query?: Record<string, string>; localPort?: number } = {},
): BuiltRequest {
  const host = recipe.hosts[0]!;
  let origin: string;
  if (recipe.type === "local") {
    const port = input.localPort ?? recipe.local_port;
    input = { ...input, localPort: port };
    if (!input.localPort || !Number.isInteger(input.localPort) || input.localPort < 1 || input.localPort > 65535) {
      throw new RequestBuildError("this test recipe needs a local port");
    }
    origin = `http://${host}:${input.localPort}`;
  } else {
    origin = `https://${host}`;
  }

  const path = op.path.replace(PLACEHOLDER, (_m, name: string) => {
    const value = input.pathParams?.[name];
    if (value === undefined || !isValidPathValue(value)) throw new RequestBuildError(`missing or invalid value for {${name}}`);
    return encodeURIComponent(value);
  });
  const prefix = `${recipe.base_path ?? ""}${recipe.api_version ? `/${recipe.api_version}` : ""}`;

  const url = new URL(`${origin}${prefix}${path}`);
  for (const [k, v] of Object.entries(op.params ?? {})) url.searchParams.set(k, String(v));
  for (const [k, v] of Object.entries(input.query ?? {})) url.searchParams.set(k, v);
  return { url: url.toString(), method: op.method, host: url.hostname };
}
