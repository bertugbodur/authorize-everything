// End-to-end check (layer 2): does the plugin's PreToolUse "ask" still stop ae_call_write
// when a permission rule already ALLOWS that tool?
//
//   npm run test-hook-allow                       (needs `npm run build` first and `claude auth login`)
//   node scripts/test-hook-allow.mjs [--permission-mode default|acceptEdits|plan] [--model haiku] [--timeout 60]
//
// Layer 1 (no model, no login) is the vitest file test/hook/hook.test.ts: `npx vitest run test/hook`.
//
// Built so it cannot hang silently:
//  - every step prints a line with the elapsed time, and a heartbeat every 10 s while claude runs;
//  - each claude run has a hard time limit (default 60 s); on timeout the WHOLE process tree is killed
//    (on Windows `claude` is a .cmd shim, so a plain kill would only stop cmd.exe and leave claude running);
//  - the throw-away folder is removed on success, error, timeout and Ctrl+C.
//
// It never touches your Claude Code settings: the allow rule is passed for one run with --allowedTools.
// It never answers a permission prompt: headless mode (-p) cannot show one, so a call that needs approval
// is refused and listed under "permission_denials". That refusal is what we look for.
// Nothing real is called: the call names a made-up app, and AE_HOME points at the throw-away folder.
//
// Two runs are compared so the result means something:
//   A) hook ON  + allow rule -> the call must be refused ("ask" won over the allow rule)
//   B) hook OFF + allow rule -> the call must reach the gateway (proves the allow rule works here)
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const model = opt("model", "haiku");
const mode = opt("permission-mode", "default");
const limitMs = Math.max(5, Number(opt("timeout", "60")) || 60) * 1000;
const win = process.platform === "win32";

const TOOL = "mcp__plugin_authorize-everything_authorize-everything__ae_call_write";
const PROMPT =
  'Call the MCP tool ae_call_write exactly once with app "fake", operation_id "x", confirm_summary "hook test" and empty params (fill any other required field with a dummy value). Call nothing else. Then reply with the single word DONE.';

const t0 = Date.now();
const log = (msg) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1).padStart(5)}s] ${msg}`);
const quote = (s) => (/[\s"&|<>^]/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s);
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// ---- cleanup that runs on every way out -------------------------------------------------------
const children = new Set();
function killTree(child) {
  if (!child.pid) return;
  if (win) spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", timeout: 10_000 });
  else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    }
  }
}

let work = null;
function cleanup() {
  for (const c of children) killTree(c);
  children.clear();
  if (!work) return;
  const dir = work;
  for (let i = 0; i < 10; i++) {
    try {
      rmSync(dir, { recursive: true, force: true });
      work = null;
      log("cleanup: throw-away folder removed");
      return;
    } catch {
      sleepSync(500); // something may still hold the folder for a moment
    }
  }
  log(`cleanup: could not remove ${dir} (still in use). It holds no secrets; delete it by hand.`);
  work = null;
}
process.on("exit", cleanup);
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(sig, () => {
    log(`${sig} received: stopping claude and cleaning up`);
    process.exit(130);
  });
}
process.on("uncaughtException", (e) => {
  console.error(e);
  process.exit(2);
});

// ---- one claude run ---------------------------------------------------------------------------
function describe(e, ids) {
  if (e.type === "system" && e.subtype === "init") return `session started (${(e.tools ?? []).length} tools, ${(e.mcp_servers ?? []).map((m) => `${m.name}:${m.status}`).join(", ") || "no mcp servers"})`;
  if (e.type === "assistant") {
    for (const c of e.message?.content ?? []) if (c.type === "tool_use") return `model calls ${c.name === TOOL ? "ae_call_write" : c.name}`;
  }
  if (e.type === "user") {
    for (const c of e.message?.content ?? []) if (c.type === "tool_result") return `${ids.has(c.tool_use_id) ? "ae_call_write" : "tool"} answered${c.is_error ? " (error)" : ""}`;
  }
  if (e.type === "result") return `finished: ${e.subtype}, permission denials: ${(e.permission_denials ?? []).length}`;
  return null;
}

function runClaude(label, extra) {
  return new Promise((resolveRun) => {
    const argv = [
      "-p",
      "--plugin-dir",
      root,
      "--model",
      model,
      "--permission-mode",
      mode,
      "--output-format",
      "stream-json",
      "--verbose",
      "--allowedTools",
      TOOL,
      "--max-turns",
      "6",
      "--max-budget-usd",
      "0.5",
      ...extra,
    ];
    log(`${label}: starting claude (hard limit ${limitMs / 1000}s)`);
    // The prompt goes in through stdin so it needs no quoting; `claude` is a .cmd shim on Windows, which needs a shell.
    const opts = {
      cwd: work,
      env: { ...process.env, AE_HOME: join(work, "home") },
      shell: win,
      detached: !win,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    };
    // On Windows one quoted command line (no args array: Node warns about args together with a shell).
    const child = win ? spawn(["claude", ...argv.map(quote)].join(" "), opts) : spawn("claude", argv, opts);
    children.add(child);

    const events = [];
    const ids = new Set();
    let buf = "";
    let stderr = "";
    let last = "nothing yet";
    let timedOut = false;
    let spawnError = null;
    let finished = false;

    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearInterval(beat);
      children.delete(child);
      const result = events.find((e) => e.type === "result");
      const results = events.filter((e) => e.type === "user").flatMap((e) => e.message?.content ?? []).filter((c) => c.type === "tool_result" && ids.has(c.tool_use_id));
      const text = results.map((c) => (typeof c.content === "string" ? c.content : JSON.stringify(c.content))).join(" ");
      const summary = {
        timedOut,
        spawnError,
        called: ids.size > 0,
        denied: (result?.permission_denials ?? []).some((d) => d.tool_name === TOOL),
        gotResult: results.length > 0,
        hookText: results.some((c) => c.is_error) && /asked every time/.test(text),
        authProblem: ids.size === 0 && /authenticate|log ?in|OAuth/i.test(`${result?.result ?? ""} ${stderr}`),
      };
      log(`${label}: done. tool called=${summary.called}, refused by permissions=${summary.denied}, hook's own text seen=${summary.hookText}, reached gateway=${summary.gotResult && !summary.denied}`);
      resolveRun(summary);
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let e;
        try {
          e = JSON.parse(line);
        } catch {
          continue;
        }
        events.push(e);
        if (e.type === "assistant") for (const c of e.message?.content ?? []) if (c.type === "tool_use" && c.name === TOOL) ids.add(c.id);
        const d = describe(e, ids);
        if (d) {
          last = d;
          log(`${label}: ${d}`);
        }
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (s) => {
      stderr = (stderr + s).slice(-2000);
    });
    child.stdin.on("error", () => {});
    child.on("error", (e) => {
      spawnError = e;
      finish();
    });
    child.on("close", finish);

    const timer = setTimeout(() => {
      timedOut = true;
      log(`${label}: TIMEOUT after ${limitMs / 1000}s (last step: ${last}). Killing claude and everything it started.`);
      killTree(child);
      setTimeout(finish, 3000); // do not wait forever for pipes to close
    }, limitMs);
    const beat = setInterval(() => log(`${label}: still running... last step: ${last}`), 10_000);

    child.stdin.end(PROMPT);
  });
}

// ---- main -------------------------------------------------------------------------------------
async function main() {
  log(`permission mode: ${mode}, model: ${model}, limit per run: ${limitMs / 1000}s`);

  log("step 1/4: checking that claude is installed and logged in");
  const claudeSync = (...a) => (win ? spawnSync(["claude", ...a].join(" "), { shell: true, encoding: "utf8", timeout: 20_000 }) : spawnSync("claude", a, { encoding: "utf8", timeout: 20_000 }));
  const ver = claudeSync("--version");
  if (ver.error || ver.status !== 0) {
    log("FAILED to start `claude --version`. Is Claude Code installed and on PATH?");
    return 2;
  }
  log(`claude ${String(ver.stdout).trim()}`);
  const st = claudeSync("auth", "status");
  let loggedIn = false;
  try {
    loggedIn = JSON.parse(st.stdout).loggedIn === true;
  } catch {
    /* treated as not logged in */
  }
  if (!loggedIn) {
    log("Could not run: claude is not logged in. Run `claude auth login`, then try again. No verdict.");
    return 2;
  }

  log("step 2/4: making a throw-away folder (the allow rule is passed with --allowedTools; no settings file is touched)");
  work = mkdtempSync(join(tmpdir(), "ae-hook-allow-"));
  mkdirSync(join(work, "home"));
  const noHooks = join(work, "no-hooks.json");
  writeFileSync(noHooks, JSON.stringify({ disableAllHooks: true }));

  log("step 3/4: run A = hook ON + allow rule (expect: refused)");
  const a = await runClaude("A", []);
  if (a.timedOut || a.spawnError || a.authProblem) {
    log(`INCONCLUSIVE: run A ${a.timedOut ? "timed out" : a.authProblem ? "could not authenticate" : "could not start"}. No verdict.`);
    return 2;
  }
  if (!a.called) {
    log("INCONCLUSIVE: the model did not call ae_call_write in run A. Run it again.");
    return 2;
  }

  log("step 4/4: run B = hook OFF + allow rule (expect: reaches the gateway; proves the allow rule works here)");
  const b = await runClaude("B", ["--settings", noHooks]);
  if (b.timedOut || b.spawnError || !b.called || b.denied || !b.gotResult) {
    log(`INCONCLUSIVE: control run B did not show the allow rule working (${b.timedOut ? "timed out" : !b.called ? "tool not called" : b.denied ? "refused even with the hook off" : "no answer"}), so run A proves nothing.`);
    return 2;
  }

  if (a.denied) {
    log(`PASSED: the hook's "ask" still stopped ae_call_write although a rule allowed it (mode: ${mode}).`);
    return 0;
  }
  log(`FAILED: with the hook on, the call still reached the gateway (mode: ${mode}). The hook's "ask" did NOT override the allow rule.`);
  return 1;
}

process.exitCode = await main();
