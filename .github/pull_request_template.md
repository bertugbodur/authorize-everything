## What changes

## Checklist
- [ ] `npm run typecheck`, `npm test`, `npm run build`, `npm run scan-secrets` pass
- [ ] No real keys, tokens, account names, ids or personal data anywhere (code, recipes, tests, screenshots)

### If this adds or changes a recipe
- [ ] I read every entry in `hosts` and every `token_url`: the key may go only there
- [ ] Nothing offers write access by default; every write operation has `write: true` and a write scope
- [ ] I compared it with the provider's official documentation and set `checked_at`
- [ ] It uses the official API only and does not break the provider's terms
- [ ] I checked whether an official Claude connector already exists
