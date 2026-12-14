# Security model

This describes what the plugin does to protect you, and where the protection ends.

## What is protected, and how

| Risk | Protection |
|---|---|
| A key leaks into the chat | Keys are typed into a page on `127.0.0.1` and go straight to the OS keychain. No tool returns a key; errors and responses are scrubbed of known key values and of key-shaped text, including credential-named JSON fields. |
| A key is sent to the wrong place | Recipes list their hosts; you confirm them when connecting; calls only go there, over https, with redirects to other hosts refused. If a recipe's hosts change later, calls are blocked until you reconnect. Recipes cannot contain full URLs, wildcards or IP addresses. |
| A malicious recipe | Recipes are data and strictly validated (unknown fields are errors). Recipes from outside the plugin need `--untrusted-recipe` and show a warning with the hosts. |
| Claude changes something without you | Read and write are separate tools. `ae_call` refuses write operations. `ae_call_write` needs: an operation marked as a write, write access switched on at connect time, the needed permissions granted, and a summary. It never retries. A `PreToolUse` hook then asks you for every call. |
| A tool allow rule hides the question | The hook answers "ask" for `ae_call_write` regardless of what you allowed before, and has no code path that answers "allow". If the hook cannot run, the call is blocked. (Tested: the "ask" still stops the call when you allowed the tool, in the `default` and `acceptEdits` modes; modes that skip all prompts were not tested. See the test below.) |
| Text from an API tells Claude what to do | Fields a recipe marks as untrusted are wrapped and a notice is added. This lowers the risk; it does not remove it. |
| The provider blocks your account for too many requests | Quota headers are read (Meta); requests slow down from 80 % and stop at 100 %, and Meta's rate-limit error codes also stop calls. |
| The setup page is attacked or leaks | It listens on `127.0.0.1` only, behind a random one-time address, and checks the Host and Origin headers. It loads nothing from the internet (its two fonts are inside the page). It runs exactly one small fixed script (countdown, show/hide key, permission counter); the page's Content-Security-Policy allows that script by its hash and nothing else, and no recipe or user text is ever placed in it. All recipe text is HTML-escaped. With scripts blocked the form still works. |
| A stolen or forgotten key | `ae keys` shows expiry and what exists; `ae audit` shows unused permissions; `ae disconnect` deletes local keys and opens the provider's revoke page. |
| Telemetry | There is none. The only requests the plugin makes are to the hosts in the recipe you use, and (when you connect) to the public MCP registries to look for an official connector. That check sends search words taken from the recipe (for example "instagram"), nothing about you. |

## What it does not protect against

- **A compromised computer.** Anything running as you can read your keychain.
- **Permissions you grant.** If you give a key write permission at the provider, anything that holds the key can use it. Keep keys as narrow as the provider allows.
- **Approving without reading.** The prompt shows what will change; the protection depends on you reading it.
- **The provider.** Tokens, quotas and revocation behave as the provider documents.
- **The plain-file fallback.** With `--insecure-file-store` secrets sit in a file readable by anything running as you.

## Test: does "ask" still ask when you allowed the tool?

The question: the hook answers "ask" for every `ae_call_write`. If your own settings already allow that tool, does Claude Code still stop the call?

### What Claude Code's documentation says (read 2026-12-14)

- The hook decision `"ask"` makes Claude Code prompt the user to confirm; `"deny"` blocks the call. A hook that stays silent does not approve anything. ([Hooks reference, "PreToolUse decision control"](https://code.claude.com/docs/en/hooks#pretooluse-decision-control))
- When several hooks disagree, the order is deny, then defer, then ask, then allow. The same section says deny and ask *rules* are still checked whatever a hook returns. ([same section](https://code.claude.com/docs/en/hooks#pretooluse-decision-control), and [Permissions, "Precedence among rules, hooks, and mods"](https://code.claude.com/docs/en/permissions#precedence-among-rules-hooks-and-mods))
- Nowhere does it say in so many words that a hook's "ask" beats a user *allow* rule. The pages only say the hook's "ask" sends the call to the permission prompt, and that hooks run before the prompt. That is why it was tested below.
- Nothing there says what a hook's "ask" does in `bypassPermissions` mode.
- **A hook that times out is not a gate.** The docs say a PreToolUse hook that times out lets the call continue through the normal permission flow, so with an allow rule the call would run. This plugin's hook is a tiny local script with a 10 second limit; it is also why you should not add `ae_call_write` to your own allow list.

### What was measured

**Result (Windows 11, Claude Code 2.1.329, headless `claude -p`, model haiku): yes, the hook still stops it.** Same result in permission modes `default` and `acceptEdits`.

| Run | Hook | Allow rule | What happened |
|---|---|---|---|
| A | on | yes | The call was refused and listed under `permission_denials`. The tool result was the hook's own text: "This is asked every time, even if you allowed the tool before." |
| B | off | yes | The call went through to the gateway (answered with an error for a made-up app). So the allow rule does work in this setup, and run A's refusal is the hook's doing. |

How it was done: the allow rule was given for one run with `--allowedTools` in a throw-away folder, never written into any settings file, and the made-up app `fake` was called, so nothing real was contacted. An earlier attempt with a rule in a scratch project's settings file was ignored because that folder was not a trusted workspace; that scratch rule has since been emptied. No allow rule for `ae_call_write` was ever added to a real settings file.

**What this does not show:**

- A headless run cannot display a prompt, so "refused" stands for "needs your approval". The interactive prompt itself was not tried by hand.
- `bypassPermissions` ("skip all prompts") was not tested and was left out on purpose. Treat that mode as one where write calls may go through without you seeing them.
- Only one Claude Code version and one operating system were tried. A later Claude Code version could change how hooks and rules combine, so re-run the test after updating.

### Running the tests yourself

The check has two layers.

**Layer 1: the hook itself, no model, no login (a few seconds).** It starts the built `dist/hook.js` as its own process, feeds it a sample PreToolUse JSON on stdin, and checks that the output says `permissionDecision: "ask"` for `ae_call_write`, that it prints nothing for any other tool, and that it asks (never allows) when the input is unreadable. Every process has a 15 second limit.

```
npm run build
npx vitest run test/hook
```

**Layer 2: end to end with a real Claude Code (about 30 seconds, two small model calls).**

```
claude auth login
npm run test-hook-allow
```

It cannot hang silently: each step prints a line with the elapsed time (plus a heartbeat every 10 seconds), each `claude` run has a hard 60 second limit (`--timeout <seconds>` changes it), and on a timeout it kills `claude` together with everything `claude` started. The throw-away folder is deleted after success, an error, a timeout and Ctrl+C. (Ctrl+C handling is written but was not exercised by an automated test; the timeout path was.)

The script gives the allow rule for that one run with `--allowedTools`, so nothing is written to any settings file and nothing needs deleting afterwards. It runs the same request twice:

| Run | Hook | Allow rule | Expected |
|---|---|---|---|
| A | on | yes | the call is refused (listed under `permission_denials`): "ask" won |
| B | off | yes | the call goes through: proves the allow rule works in this setup |

It ends with `PASSED` (exit 0), `FAILED` (exit 1: with the hook on, the call still reached the gateway) or `INCONCLUSIVE` / `Could not run` (exit 2: timeout, not logged in, the model did not call the tool, or the control run B did not go through). Run it with `--permission-mode acceptEdits` (and others) to see those modes too. A headless run cannot show a prompt, so "refused" here stands for "needs your approval"; the interactive prompt itself is not tested.

Even so, there is no reason to add `ae_call_write` to your own allow list, and write access should stay switched off unless you need it.

## Reporting a problem

See [SECURITY.md](../SECURITY.md).
