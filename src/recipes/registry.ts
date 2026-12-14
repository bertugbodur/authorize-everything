import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertApp, VaultError } from "../vault/names.js";
import { parseRecipe } from "./load.js";
import type { Recipe } from "./schema.js";

/** The plugin's own recipes/ folder: found by walking up to the folder that holds package.json. */
export function bundledRecipesDir(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 5; i++) {
    if (existsSync(join(dir, "package.json"))) return join(dir, "recipes");
    dir = dirname(dir);
  }
  throw new Error("could not locate the recipes folder");
}

export async function loadBundledRecipe(id: string): Promise<Recipe> {
  assertApp(id); // blocks path tricks like ../ before any file is touched
  const file = join(bundledRecipesDir(), `${id}.yaml`);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new VaultError("not_found", `there is no bundled recipe named "${id}"`);
    }
    throw err;
  }
  const recipe = parseRecipe(text);
  if (recipe.id !== id) throw new Error(`recipe file "${id}.yaml" declares a different id`);
  return recipe;
}

/** A recipe from outside the plugin. The caller must have asked for it with --untrusted-recipe. */
export async function loadRecipeFile(path: string): Promise<Recipe> {
  return parseRecipe(await readFile(path, "utf8"));
}
