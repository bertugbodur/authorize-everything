import { readdirSync, readFileSync, existsSync } from "node:fs";
import { describe, expect, it } from "vitest";

const root = new URL("../../", import.meta.url);
const read = (p: string) => readFileSync(new URL(p, root), "utf8");

describe("plugin skills", () => {
  const names = ["connect", "keys", "permissions-audit", "disconnect"];
  it("has the four skills, each with a name matching its folder and a description", () => {
    for (const n of names) {
      const text = read(`skills/${n}/SKILL.md`);
      // \r?\n: the file may be checked out with Windows line endings (CRLF).
      const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
      expect(match, `${n}/SKILL.md must start with a --- frontmatter block`).not.toBeNull();
      const front = match![1]!;
      expect(front).toMatch(new RegExp(`^name: ${n}$`, "m"));
      expect(front).toMatch(/^description: .{20,}/m);
    }
    expect(readdirSync(new URL("skills/", root)).sort()).toEqual([...names].sort());
  });

  it("call the CLI through the plugin root and never ask for secrets in chat", () => {
    for (const n of names) {
      const text = read(`skills/${n}/SKILL.md`);
      expect(text, n).toContain('node "${CLAUDE_PLUGIN_ROOT}/dist/cli.js"');
    }
    const connect = read("skills/connect/SKILL.md");
    expect(connect).toMatch(/Never ask for a key/);
    expect(connect).toMatch(/not here/);
    expect(connect).toMatch(/Do not press "Allow"/);
  });

  it("only let the user start them, and the delete one waits for a yes", () => {
    for (const n of names) expect(read(`skills/${n}/SKILL.md`), n).toContain("disable-model-invocation: true");
    expect(read("skills/disconnect/SKILL.md")).toMatch(/clear yes/);
    expect(read("skills/disconnect/SKILL.md")).toContain("not revoked");
  });

  it("never tell Claude to edit settings or add allow rules", () => {
    for (const n of names) expect(read(`skills/${n}/SKILL.md`), n).not.toMatch(/settings\.json|permissions\.allow/);
  });
});

describe("plugin layout", () => {
  it("has no bin/ folder and no write allow rule shipped", () => {
    expect(existsSync(new URL("bin", root))).toBe(false);
    expect(JSON.parse(read(".claude-plugin/plugin.json"))).not.toHaveProperty("permissions");
  });

  it("declares the gateway in plugin.json, not in a root .mcp.json", () => {
    // A root .mcp.json is also read as a project file when Claude Code starts inside this folder,
    // where ${CLAUDE_PLUGIN_ROOT} is empty and the server fails to start ("Connection closed").
    expect(existsSync(new URL(".mcp.json", root))).toBe(false);
    const server = JSON.parse(read(".claude-plugin/plugin.json")).mcpServers["authorize-everything"];
    expect(server).toEqual({ command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/dist/gateway.js"] });
  });
});
