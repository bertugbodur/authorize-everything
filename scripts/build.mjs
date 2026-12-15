// Bundles the gateway and the CLI so the plugin runs without a full node_modules tree.
// The native keychain module cannot be bundled and stays external (see README, open question).
import { build } from "esbuild";

const common = {
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  external: ["@napi-rs/keyring"],
  logLevel: "info",
};
const requireShim = "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);";

await build({
  ...common,
  entryPoints: ["src/gateway/main.ts"],
  outfile: "dist/gateway.js",
  banner: { js: requireShim },
});
await build({
  ...common,
  entryPoints: ["src/cli-main.ts"],
  outfile: "dist/cli.js",
  banner: { js: `#!/usr/bin/env node\n${requireShim}` },
});
await build({
  ...common,
  entryPoints: ["src/hook/main.ts"],
  outfile: "dist/hook.js",
  banner: { js: requireShim },
});
