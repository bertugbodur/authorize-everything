/**
 * PreToolUse hook (handoff §5.5, §8 problem 9): every call of ae_call_write makes Claude Code ask the user.
 *
 * MCP tool annotations are only hints, and a user may have an allow rule for the tool. This hook
 * answers "ask" for every write call and has no code path that answers "allow" or stays silent for it.
 * If its input cannot be understood it asks as well (it fails toward asking, never toward allowing).
 */

export const WRITE_TOOL = "ae_call_write";

const MAX_FIELD = 300;
const MAX_JSON = 600;

/** One line, no control or bidirectional characters, limited length: safe to show in a prompt. */
export function plain(value: unknown, max = MAX_FIELD): string {
  const text = typeof value === "string" ? value : JSON.stringify(value) ?? "";
  // eslint-disable-next-line no-control-regex
  const clean = text.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g, " ").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function ask(reason: string): string {
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: reason },
  });
}

/**
 * @returns the JSON the hook prints, or null when the call is not an ae_call_write call
 * (then the hook has no opinion and prints nothing).
 */
export function decide(rawInput: string): string | null {
  let input: unknown;
  try {
    input = JSON.parse(rawInput);
  } catch {
    return ask("authorize-everything: a write call came in that this check could not read. Approve only if you expected it.");
  }
  if (!isObj(input)) return ask("authorize-everything: a write call came in that this check could not read. Approve only if you expected it.");

  const tool = typeof input.tool_name === "string" ? input.tool_name : "";
  if (tool !== "" && !tool.endsWith(`__${WRITE_TOOL}`) && tool !== WRITE_TOOL) return null;

  const args = isObj(input.tool_input) ? input.tool_input : {};
  const lines = [
    `authorize-everything wants to CHANGE data in ${plain(args.app ?? "an app", 64)}${args.profile ? ` (${plain(args.profile, 64)})` : ""}: operation ${plain(args.operation_id ?? "?", 64)}.`,
    `Claude says: "${plain(args.confirm_summary ?? "(no summary given)")}"`,
  ];
  if (args.params !== undefined) lines.push(`Parameters: ${plain(args.params, MAX_JSON)}`);
  if (args.body !== undefined) lines.push(`Body: ${plain(args.body, MAX_JSON)}`);
  lines.push("This is asked every time, even if you allowed the tool before. Check that the parameters match what you want.");
  return ask(lines.join("\n"));
}
