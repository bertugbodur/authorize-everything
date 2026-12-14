---
name: keys
description: List the apps connected through authorize-everything, with masked keys, permissions, write status and expiry dates. Use when the user asks which keys or connections exist, or when a key is about to expire.
disable-model-invocation: true
---

# Saved connections

Run, in the terminal:

```
node "${CLAUDE_PLUGIN_ROOT}/dist/cli.js" keys
```

Show the result plainly. Keys are always masked (last four characters at most); never try to reveal a full key and never read the keychain any other way.

Point out, in this order: connections that are expired or close to expiry, connections with write access ENABLED, and connections with missing secrets. For anything that needs fixing, tell the user the command to run (`connect <app>` to renew or `disconnect <app>` to remove). Do not run those for them without being asked.
