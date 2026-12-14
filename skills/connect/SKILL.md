---
name: connect
description: Connect an app (for example Instagram or Meta Ads) to Claude Code with the user's own key. Use when the user wants to connect, add or set up an app through authorize-everything.
disable-model-invocation: true
argument-hint: <app> [--profile <name>]
---

# Connect an app

Connect the app named in the arguments (`$ARGUMENTS`). If no app was given, ask which one; the bundled apps are listed by the `ae_list_connections` tool and by the files in the plugin's `recipes/` folder.

## Rules that never bend

- **Never ask for a key, token, password or app secret in this chat, and never accept one pasted here.** If the user pastes one anyway, do not repeat it, do not use it, and tell them to type it into the setup page instead (and to rotate it if it matters).
- Do not press "Allow" or any confirm button for the user. The user does that themselves, on the provider's page.
- Do not edit the user's Claude Code settings or add permission rules.

## Steps

1. Check first whether an official connector already exists. The command in step 2 does this itself and lists what it finds. Search results are unverified hints, so say that plainly, point the user to https://claude.ai/directory, and let the user decide.
2. Run, in the terminal:

   ```
   node "${CLAUDE_PLUGIN_ROOT}/dist/cli.js" connect <app> [--profile <name>]
   ```

   It prints a local address (127.0.0.1) and opens it in the user's browser. If the command asks "Connect with this plugin anyway?", relay that question to the user and only continue on their yes (re-run with `--yes` only after they said yes).
3. Tell the user: "Type your key on the page that just opened, not here." Explain what they will see: which permissions are asked for, that write permissions are off unless they tick one, and that the page lives only on their computer.
4. When the command finishes, report in plain words what it printed: connected or not, whether the test call worked, whether write access is on, and any `Note:` lines. Do not guess about anything it did not print.
5. Offer to run a first read-only call (for example with `ae_call`) only if the user wants one.
