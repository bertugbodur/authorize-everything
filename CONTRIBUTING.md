# Contributing

- Tests never contact a real service. Use the fake servers in `test/helpers/` and fake keys that look like `TEST_TOKEN_xxx`. Never commit a real key, token or secret, or anything personal (real account names, ids, screenshots of a real account).
- Run `npm run typecheck`, `npm test`, `npm run build`, `npm run smoke` and `npm run scan-secrets` before you open a pull request.
- New recipes: read [docs/adding-a-recipe.md](docs/adding-a-recipe.md). New quirks need reviewed code and tests.
- Keep the defaults safe: read-only by default, writes behind `ae_call_write` and the hook, no new network destinations without discussion, no telemetry.
- Windows, macOS and Linux must keep working.
