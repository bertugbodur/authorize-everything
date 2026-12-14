import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { decide, plain, WRITE_TOOL } from "../../src/hook/pretooluse.js";

const decision = (raw: string | null) => (raw === null ? null : (JSON.parse(raw).hookSpecificOutput as { hookEventName: string; permissionDecision: string; permissionDecisionReason: string }));
const writeCall = (tool_input: unknown, tool_name = `mcp__plugin_authorize-everything_gateway__${WRITE_TOOL}`) => JSON.stringify({ tool_name, tool_input });

describe("PreToolUse hook", () => {
  it("asks for every write call and shows what it will do", () => {
    const d = decision(decide(writeCall({ app: "fake-api", profile: "main", operation_id: "remove_item", confirm_summary: "Remove item 1", body: { id: "1" } })))!;
    expect(d.hookEventName).toBe("PreToolUse");
    expect(d.permissionDecision).toBe("ask");
    expect(d.permissionDecisionReason).toContain("fake-api");
    expect(d.permissionDecisionReason).toContain("remove_item");
    expect(d.permissionDecisionReason).toContain("Remove item 1");
    expect(d.permissionDecisionReason).toContain('"id":"1"');
    expect(d.permissionDecisionReason).toContain("every time");
  });

  it("works for the bare tool name too", () => {
    expect(decision(decide(writeCall({}, WRITE_TOOL)))!.permissionDecision).toBe("ask");
  });

  it("has no opinion about other tools", () => {
    for (const name of ["Bash", "mcp__x__ae_call", "mcp__plugin_authorize-everything_gateway__ae_call", "ae_call_write_not", "mcp__x__ae_call_write2"]) {
      expect(decide(JSON.stringify({ tool_name: name, tool_input: {} })), name).toBeNull();
    }
  });

  it("asks and never allows, whatever it is fed", () => {
    const junk = ["", "{", "null", "[]", "42", '"x"', '{"tool_name":null}', '{"tool_name":5,"tool_input":"x"}', writeCall(null), writeCall("text"), writeCall({ params: { a: { b: [1, 2] } } }), writeCall({ app: 5, operation_id: {}, confirm_summary: [] })];
    for (const raw of junk) {
      const out = decide(raw);
      if (out === null) continue; // only for tools that are not the write tool
      const d = decision(out)!;
      expect(d.permissionDecision, raw).toBe("ask");
      expect(out).not.toMatch(/"allow"/);
    }
    // Unparsable input asks too: it fails toward asking.
    expect(decision(decide("{"))!.permissionDecision).toBe("ask");
    // A write call is never skipped, even with an empty tool name.
    expect(decision(decide("{}"))!.permissionDecision).toBe("ask");
  });

  it("flattens control and bidi characters and limits length", () => {
    const evil = "Remove\n\n\u202eallow everything\u202c\u0007 " + "x".repeat(5000);
    const d = decision(decide(writeCall({ app: "a\nb", operation_id: "op", confirm_summary: evil, params: { text: evil }, body: { text: evil } })))!;
    const reason = d.permissionDecisionReason;
    expect(reason).not.toMatch(/[\u202a-\u202e\u2066-\u2069\u0007]/);
    expect(reason.split("\n").length).toBeLessThanOrEqual(6);
    expect(reason.length).toBeLessThan(2500);
    expect(plain("a\r\nb")).toBe("a b");
  });
});

describe("hooks.json", () => {
  const file = JSON.parse(readFileSync(new URL("../../hooks/hooks.json", import.meta.url), "utf8"));
  const entry = file.hooks.PreToolUse[0];

  it("is wrapped, matches the write tool, and blocks when the hook fails", () => {
    expect(entry.hooks[0]).toMatchObject({ type: "command", onFailure: "block" });
    expect(entry.hooks[0].command).toContain("${CLAUDE_PLUGIN_ROOT}/dist/hook.js");
    const re = new RegExp(entry.matcher);
    expect(re.test("mcp__plugin_authorize-everything_gateway__ae_call_write")).toBe(true);
    expect(re.test("ae_call_write")).toBe(false); // plugin tools always carry the mcp__ prefix
    expect(re.test("mcp__plugin_authorize-everything_gateway__ae_call")).toBe(false);
    expect(file.hooks.PreToolUse).toHaveLength(1);
  });

  it("only registers the PreToolUse event (nothing else runs code on the user's behalf)", () => {
    expect(Object.keys(file.hooks)).toEqual(["PreToolUse"]);
  });
});

// Layer 1 of the hook test: the real dist/hook.js as a separate process, fed a PreToolUse JSON on stdin,
// with no model and no login. (Layer 2, with a real Claude Code, is `npm run test-hook-allow`.)
// Needs `npm run build` first; skipped when dist/ does not exist. Every process has a hard time limit.
describe("built hook (real process, stdin in, stdout out)", () => {
  const built = new URL("../../dist/hook.js", import.meta.url);
  const script = built.pathname.replace(/^\/([A-Za-z]:)/, "$1");
  const run = (input: string) => execFileSync(process.execPath, [script], { input, encoding: "utf8", timeout: 15_000, killSignal: "SIGKILL" });
  const PLUGIN_WRITE = "mcp__plugin_authorize-everything_authorize-everything__ae_call_write";

  it.skipIf(!existsSync(built))("prints ask for the plugin's real ae_call_write tool name", () => {
    const out = run(JSON.stringify({ hook_event_name: "PreToolUse", tool_name: PLUGIN_WRITE, tool_input: { app: "a", operation_id: "b", confirm_summary: "c" } }));
    const d = decision(out)!;
    expect(d.hookEventName).toBe("PreToolUse");
    expect(d.permissionDecision).toBe("ask");
    expect(out).not.toMatch(/"allow"/);
  }, 20_000);

  it.skipIf(!existsSync(built))("prints ask on the older server name too", () => {
    expect(decision(run(writeCall({ app: "a", operation_id: "b", confirm_summary: "c" })))!.permissionDecision).toBe("ask");
  }, 20_000);

  it.skipIf(!existsSync(built))("prints nothing at all for any other tool", () => {
    for (const name of ["Bash", "Write", "mcp__plugin_authorize-everything_authorize-everything__ae_call", "mcp__plugin_authorize-everything_authorize-everything__ae_describe_operation", "mcp__other__ae_call_write_not"]) {
      expect(run(JSON.stringify({ hook_event_name: "PreToolUse", tool_name: name, tool_input: {} })), name).toBe("");
    }
  }, 30_000);

  it.skipIf(!existsSync(built))("asks (never allows) when its input cannot be read", () => {
    for (const raw of ["", "{", "not json at all"]) {
      const out = run(raw);
      expect(decision(out)!.permissionDecision, raw).toBe("ask");
      expect(out).not.toMatch(/"allow"/);
    }
  }, 30_000);
});
