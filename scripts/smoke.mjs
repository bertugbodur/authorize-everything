// End-to-end smoke test of the BUILT cli against a tiny fake server and the REAL OS keychain.
// Run: npm run build && node scripts/smoke.mjs
// It uses throwaway metadata in a temp folder and removes its keychain entries at the end.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const KEY = "TEST_TOKEN_smoke_key_0123456789";
const home = mkdtempSync(join(tmpdir(), "ae-smoke-"));
const seen = [];

const server = createServer((req, res) => {
  seen.push(req.headers["x-api-key"]);
  res.setHeader("content-type", "application/json");
  if (req.headers["x-api-key"] !== KEY) {
    res.statusCode = 401;
    return res.end(JSON.stringify({ error: `bad key ${req.headers["x-api-key"]}` }));
  }
  res.end(JSON.stringify({ orders: [{ id: "o1" }] }));
});
await new Promise((r) => server.listen(0, r));
const port = server.address().port;

const run = (args, onLine) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, ["dist/cli.js", ...args], { env: { ...process.env, AE_HOME: home } });
    let all = "";
    let buf = "";
    const feed = (d) => {
      all += d;
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        onLine?.(buf.slice(0, i), child);
        buf = buf.slice(i + 1);
      }
    };
    child.stdout.on("data", feed);
    child.stderr.on("data", feed);
    child.on("close", (code) => resolve({ code, output: all }));
  });

const outputs = [];
let failed = false;
const check = (cond, msg) => {
  console.log(`${cond ? "ok  " : "FAIL"} ${msg}`);
  if (!cond) failed = true;
};

try {
  const connect = await run(
    ["connect", "--recipe-file", "test/fixtures/fake-shop.yaml", "--untrusted-recipe", "--local-port", String(port), "--no-browser"],
    async (line) => {
      if (!line.startsWith("http://127.0.0.1:")) return;
      const u = new URL(line.trim());
      const body = new URLSearchParams({ confirm_hosts: "on", method: "api_key", scope: "orders.read", secret__api_key__api_key: KEY });
      await fetch(`${line.trim()}connect`, {
        method: "POST",
        headers: { origin: u.origin, "content-type": "application/x-www-form-urlencoded" },
        body,
      });
    },
  );
  outputs.push(connect.output);
  check(connect.code === 0, "ae connect exits 0");
  check(seen.includes(KEY), "fake server received the key from the test call");

  const keys = await run(["keys"]);
  outputs.push(keys.output);
  check(keys.output.includes("fake-shop:default") && keys.output.includes("••••6789"), "ae keys lists the connection, masked");

  const gone = await run(["disconnect", "fake-shop", "--yes", "--no-browser"]);
  outputs.push(gone.output);
  check(gone.code === 0, "ae disconnect exits 0");

  const after = await run(["keys"]);
  outputs.push(after.output);
  check(after.output.includes("No connections"), "connection is gone");

  check(!outputs.join("\n").includes(KEY), "the key appears in none of the CLI output");
} finally {
  server.close();
  rmSync(home, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
