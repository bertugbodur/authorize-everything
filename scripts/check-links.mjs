#!/usr/bin/env node
// Weekly check: the documentation links in the bundled recipes still exist.
// Only fails on "gone" answers (404/410) and unreachable hosts; sites that refuse robots (403, 429, 5xx) are reported but do not fail.
import { readdirSync, readFileSync } from "node:fs";
import { parse } from "yaml";

const dir = new URL("../recipes/", import.meta.url);
let failed = 0;
for (const name of readdirSync(dir).filter((n) => n.endsWith(".yaml"))) {
  const recipe = parse(readFileSync(new URL(name, dir), "utf8"));
  const urls = [...new Set([recipe.docs, recipe.revoke_url].filter(Boolean))];
  for (const url of urls) {
    try {
      const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(20000), headers: { "user-agent": "authorize-everything-link-check" } });
      const gone = res.status === 404 || res.status === 410;
      console.log(`${gone ? "GONE" : res.ok ? "ok  " : "note"} ${res.status} ${name}: ${url}`);
      if (gone) failed++;
    } catch (err) {
      console.log(`FAIL ${name}: ${url} (${err.cause?.code ?? err.message})`);
      failed++;
    }
  }
}
process.exit(failed ? 1 : 0);
