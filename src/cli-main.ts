import open from "open";
import { createInterface } from "node:readline/promises";
import { runCli } from "./cli.js";
import { readFile, stat } from "node:fs/promises";
import { MAX_SPEC_BYTES } from "./openapi/parse.js";
import { requestJson } from "./policy/request.js";
import { FileCatalog } from "./recipes/catalog.js";
import { loadRecipeFile } from "./recipes/registry.js";
import { findOfficialAlternatives } from "./discovery/registry.js";
import { startWizard } from "./wizard/server.js";
import { openVault } from "./vault/vault.js";

const catalog = new FileCatalog();
const code = await runCli(process.argv.slice(2), {
  out: (line) => console.log(line),
  err: (line) => console.error(line),
  interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
  async confirm(question) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim());
    } finally {
      rl.close();
    }
  },
  async openUrl(url) {
    // Only ever open https links that came from a recipe the user connected with.
    if (!url.startsWith("https://")) throw new Error("refusing to open a non-https URL");
    await open(url);
  },
  loadRecipe: ({ app, file }) => (file ? loadRecipeFile(file) : catalog.get(app!)),
  listRecipes: () => catalog.list(),
  findAlternatives: (recipe) => findOfficialAlternatives(recipe),
  catalog,
  startWizard,
  async loadText(ref) {
    if (/^https:\/\//i.test(ref)) {
      const url = new URL(ref);
      // A plain GET with no credentials, only to the host the user named.
      const res = await requestJson<string>({ url: url.toString(), allowedHosts: [url.hostname], responseType: "text", maxBytes: MAX_SPEC_BYTES });
      return res.data;
    }
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(ref)) throw new Error("the OpenAPI description must be an https address or a file path");
    if ((await stat(ref)).size > MAX_SPEC_BYTES) throw new Error("the OpenAPI file is too large");
    return readFile(ref, "utf8");
  },
  saveRecipe: (app, yaml) => catalog.saveUserRecipe(app, yaml),
  openVault: ({ insecureFileStore }) => openVault({ insecureFileStore, warn: (m) => console.error(m) }),
});
process.exit(code);
