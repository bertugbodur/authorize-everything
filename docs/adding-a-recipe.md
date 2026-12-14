# Adding a recipe

Before you write one:

1. **Check for an official connector.** Look at https://claude.ai/directory. If the provider already has one, use it instead.
2. **Check for an OpenAPI description.** If the API publishes one, you may not need a recipe: `ae connect _generic-openapi --openapi <https-url|file>` generates one on your machine (reads are the GET/HEAD operations; everything else counts as a write and stays off).
3. **Use the official API only.** No scraping, no unofficial endpoints, nothing the provider's terms forbid.

## Write the recipe

1. Copy `recipes/meta-ads.yaml` to `recipes/<your-id>.yaml` and change `id` to match the file name.
2. Fill in `hosts` first. List every host that will receive the key, and nothing else (the token endpoint host must be listed too).
3. Describe the sign-in methods the provider supports. Write `steps` / `setup_steps` as short, plain instructions for someone who has never used the provider's developer pages. Never include real client ids or secrets.
4. List `scopes` with a `risk` and a plain-language sentence. Mark every permission that can change data with `write: true`.
5. Add read operations first. Give each a clear `summary_en`, declare `parameters`, name the needed `scopes`, and set `pagination` where the API pages. Mark fields with stranger-written text in `untrusted_fields`.
6. Pick a harmless read as `test_call`.
7. Set `checked_at` to today's date after you compared everything with the provider's documentation, and note the date in a comment.

## Check it

```powershell
node dist/cli.js doctor
npm test
```

`doctor` reports schema errors with the exact field. Then add a test with a fake server (see `test/helpers/fake-api-server.ts` and `test/fixtures/fake-api.yaml`): never test against the real API, and use fake keys that look like `TEST_TOKEN_xxx`.

## Open a pull request

The pull request template has a review checklist. Reviewers look at: every host, every `token_url`, every write operation, that nothing writes by default, and that no real identifiers or secrets are in the file or tests.

## Writes

Version 0.1 ships no recipe that offers writes by default. If you add write operations, they must be `write: true`, need a `scopes` entry marked `write: true`, and must be explained to the user in the permission text.
