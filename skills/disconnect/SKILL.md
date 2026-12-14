---
name: disconnect
description: Delete a connection's saved keys from this computer and open the provider's page for revoking access. Use when the user wants to disconnect, remove or reset an app connection.
disable-model-invocation: true
argument-hint: <app[:profile]> | --all
---

# Disconnect

Deleting cannot be undone, so confirm first.

1. Run `node "${CLAUDE_PLUGIN_ROOT}/dist/cli.js" keys` to show what is saved for the app in the arguments (`$ARGUMENTS`). If it is unclear which connection or profile is meant, ask.
2. Tell the user exactly what will be deleted: the connection (`app:profile`), the secrets it lists, and its local usage counters. Say that this only removes the keys from this computer: **access at the provider is not revoked** until the user revokes it on the provider's page.
3. Wait for a clear yes in this chat.
4. Run:

   ```
   node "${CLAUDE_PLUGIN_ROOT}/dist/cli.js" disconnect $ARGUMENTS --yes
   ```

5. The command opens the provider's revoke page (or prints its address). Tell the user to remove the access there themselves; do not click anything on that page for them.
