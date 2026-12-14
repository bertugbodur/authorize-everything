import { parse } from "yaml";
import { recipeSchema, type Recipe } from "./schema.js";

const MAX_RECIPE_BYTES = 256 * 1024;

export class RecipeError extends Error {
  constructor(message: string, readonly issues: string[] = []) {
    super(message);
    this.name = "RecipeError";
  }
}

/** Parses and validates recipe YAML. Aliases/anchors are disabled (no YAML bombs). */
export function parseRecipe(yamlText: string): Recipe {
  if (Buffer.byteLength(yamlText, "utf8") > MAX_RECIPE_BYTES) {
    throw new RecipeError(`recipe is larger than ${MAX_RECIPE_BYTES} bytes`);
  }
  let raw: unknown;
  try {
    raw = parse(yamlText, { maxAliasCount: 0, uniqueKeys: true, merge: false });
  } catch (err) {
    throw new RecipeError(`recipe is not valid YAML: ${(err as Error).message.split("\n")[0]}`);
  }
  const result = recipeSchema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
    throw new RecipeError(`recipe is invalid:\n  ${issues.join("\n  ")}`, issues);
  }
  return result.data;
}
