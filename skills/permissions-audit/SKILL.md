---
name: permissions-audit
description: Audit the permissions granted to each connected app against what was actually used, and suggest which to revoke. Use when the user wants to review, tighten or clean up app permissions.
disable-model-invocation: true
argument-hint: [--days <n>]
---

# Permissions audit

Run, in the terminal:

```
node "${CLAUDE_PLUGIN_ROOT}/dist/cli.js" audit $ARGUMENTS
```

(Add `--no-browser` if the user does not want provider pages opened.)

The command compares, per connection, the permissions that were granted with the operations that were actually called in the window (30 days unless `--days` is given). Only the last-use time and the call count of each operation are stored, so "used" means "called at least once in the window".

Then:

1. Summarise per connection in plain words: what is granted, what was used, what looks unused, and whether write access is on.
2. For each suggestion ("consider revoking"), explain what would stop working if the permission were removed.
3. The command prints, and may open, the provider's page where access can be removed. **The user does the revoking there themselves.** Do not click anything on it for them and do not change anything yourself.
4. Do not call a permission "safe to remove" with more certainty than the numbers give: a permission used rarely (for example once a quarter) can look unused in a short window.
