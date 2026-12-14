import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { aeHome } from "../vault/paths.js";
import { assertApp, VaultError } from "../vault/names.js";
import { parseRecipe } from "./load.js";
import { bundledRecipesDir } from "./registry.js";
import type { Recipe } from "./schema.js";

/**
 * Where the gateway finds a recipe by app id: the plugin's own recipes/ first, then the user's
 * generated recipes (AE_HOME/recipes, written by `ae connect` for OpenAPI apps).
 * A user recipe can never take over a bundled id. Whatever the file says, a call only goes to hosts
 * the user confirmed when connecting (checked again at call time).
 */
export interface Catalog {
  get(app: string): Promise<Recipe>;
}

export function userRecipesDir(home = aeHome()): string {
  return join(home, "recipes");
}

async function readIfExists(file: string): Promise<string | null> {
  try {
    return await readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

export class FileCatalog implements Catalog {
  constructor(
    private readonly home = aeHome(),
    private readonly bundledDir = bundledRecipesDir(),
  ) {}

  async get(app: string): Promise<Recipe> {
    assertApp(app);
    const text =
      (await readIfExists(join(this.bundledDir, `${app}.yaml`))) ?? (await readIfExists(join(userRecipesDir(this.home), `${app}.yaml`)));
    if (text === null) throw new VaultError("not_found", `there is no recipe for "${app}"`);
    const recipe = parseRecipe(text);
    if (recipe.id !== app) throw new Error(`recipe file for "${app}" declares a different id`);
    return recipe;
  }

  /** Every recipe file, bundled first. A broken file is listed with its error instead of hiding it. */
  async list(): Promise<{ id: string; source: "bundled" | "user"; recipe?: Recipe; error?: string }[]> {
    const out: { id: string; source: "bundled" | "user"; recipe?: Recipe; error?: string }[] = [];
    for (const [source, dir] of [["bundled", this.bundledDir], ["user", userRecipesDir(this.home)]] as const) {
      let names: string[] = [];
      try {
        names = (await readdir(dir)).filter((n) => n.endsWith(".yaml")).sort();
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
      for (const n of names) {
        const id = n.slice(0, -5);
        try {
          const recipe = parseRecipe(await readFile(join(dir, n), "utf8"));
          if (recipe.id !== id) throw new Error(`declares the id "${recipe.id}" instead of "${id}"`);
          out.push({ id, source, recipe });
        } catch (err) {
          out.push({ id, source, error: (err as Error).message.slice(0, 500) });
        }
      }
    }
    return out;
  }

  async isBundled(app: string): Promise<boolean> {
    assertApp(app);
    return (await readIfExists(join(this.bundledDir, `${app}.yaml`))) !== null;
  }

  /** Saves a generated recipe for the user. Refuses to shadow a bundled recipe. */
  async saveUserRecipe(app: string, yamlText: string): Promise<string> {
    assertApp(app);
    if (await this.isBundled(app)) throw new VaultError("duplicate", `"${app}" is the name of a bundled recipe; choose another with --app-id`);
    const dir = userRecipesDir(this.home);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, `${app}.yaml`);
    const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
    await writeFile(tmp, yamlText, { mode: 0o600 });
    await rename(tmp, file);
    return file;
  }
}
