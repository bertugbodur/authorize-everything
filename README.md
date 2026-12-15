# authorize-everything

**authorize-everything connects Claude Code to apps that have no official Claude connection. It never approves a permission screen itself: you always press "Allow" yourself, and your keys stay on your computer.**

The name does *not* mean "approve everything automatically". It means the opposite: this plugin helps you *authorize* an app on purpose, with your own account and your own key, and then keeps every change behind a question you answer.

> **Status: v0.1.0, local install only (not published, not tagged yet).** Everything below is tested against fake servers and recorded fake answers. It has not been run against a real provider account yet. See [Limits](#what-is-not-verified-yet).

## What it does

- One local gateway (an MCP server) gives Claude exactly six tools: list connections, search operations, describe an operation, call (read), call (write) and connection status.
- Small YAML **recipes** describe an app's official API (hosts, sign-in methods, operations). A recipe is data only: it cannot run code and it cannot send your key to a host it does not list.
- Your keys live in your operating system's keychain (Windows Credential Manager, macOS Keychain, Linux Secret Service). They are typed into a page served only on `127.0.0.1`, never into the chat.
- Everything is **read-only by default**. A change needs a write permission you tick yourself at connect time, *and* Claude Code asks you before every single change.
- No server, no proxy, no telemetry, no paid service. Everything runs on your machine.

Included recipes: `meta-instagram` (Instagram professional accounts through Facebook), `instagram-login` (Instagram API with Instagram Login), `meta-ads` (read-only), and `_generic-openapi` (any API that has an OpenAPI 3 description).

## What it does not do

- It never presses "Allow" on a provider's permission page. It opens the page; you click.
- It never touches your passwords, two-factor codes or CAPTCHAs, never scrapes, never copies cookies, and never uses unofficial APIs.
- It does not add allow rules to your Claude Code settings.
- Tool results never contain your keys. Error messages are scrubbed of anything that looks like a key.

## Install

**Step-by-step guide (English and Türkçe): [docs/INSTALL.md](docs/INSTALL.md)**: requirements, loading the plugin, your first connection, removal, Windows/macOS/Linux differences and common problems.

**v0.1 installs from a local copy only.** The built files (`dist/`) are not stored in the repository, so you build them yourself in the steps below. Installing with `npm` or `npx` is a plan for v0.2 (see [Roadmap](#roadmap--yol-haritası)); the package is deliberately marked `private` so it cannot be published to npm by accident. You need Node 22.19 or newer (Node 20 is not supported; the HTTP client needs 22.19):

```powershell
git clone <this repository> authorize-everything
cd authorize-everything
npm ci
npm run build
node dist/cli.js doctor
claude --plugin-dir .
```

`doctor` checks Node, the keychain and every recipe. Add `--online` to also make one read-only test call for each saved connection.

If your system has no keychain (for example a Linux server without Secret Service) the plugin refuses to connect. You can opt in to a plain file with `--insecure-file-store`; it then warns every time.

## Quick start (example with a made-up account)

In Claude Code, the skills are namespaced by the plugin name:

```
/authorize-everything:connect meta-instagram
```

That runs `ae connect meta-instagram`, which checks whether an official connector already exists (public registries, shown as unverified hints), then prints an address on `127.0.0.1` and opens it. Type your key on that page, not in the chat:

![The local setup page, first of four screens: connect, permissions, key, connected](docs/images/connect-wizard.png)

The page has four screens: how you sign in, which permissions your key has (write permissions are unticked and marked "High risk"), the key itself with the hosts it may be sent to, and a result screen after one test call. All four are shown in [docs/INSTALL.md](docs/INSTALL.md). Then ask Claude things like "list my Instagram media from the last week". Other commands:

| Skill | Command line | What it does |
|---|---|---|
| `/authorize-everything:connect <app>` | `ae connect <app>` | Connect an app (`--profile <name>` for a second account) |
| `/authorize-everything:keys` | `ae keys` | List connections with masked keys, permissions, write status, expiry |
| `/authorize-everything:permissions-audit` | `ae audit [--days N]` | Compare granted permissions with what was used; suggests what to revoke |
| `/authorize-everything:disconnect <app>` | `ae disconnect <app>` | Delete local keys and open the provider's revoke page |
| | `ae doctor [--online]` | Check that everything works |

`ae` is `node dist/cli.js` in a local copy. Deleting local keys does **not** revoke access at the provider; use the revoke page it opens.

To remove the plugin completely: run `ae disconnect --all`, revoke access on each provider's page, then remove the plugin. Keys are kept in the keychain until you disconnect them, even after the plugin is gone (`ae keys` shows what is left).

## Security in plain words

- **Your key goes only to the hosts you confirmed.** The setup page lists them and you tick a box. If a recipe later changes its hosts, calls are blocked until you reconnect. Redirects to other hosts are refused.
- **Reads and writes are separate tools.** `ae_call` only runs read operations. `ae_call_write` only runs operations a recipe marks as writes, only on connections where you enabled write access, never retries, and needs a one-line summary of the change.
- **A hook asks you before every write.** A `PreToolUse` hook answers "ask" for each `ae_call_write` call, even if you once allowed the tool, and shows you the app, operation and parameters. If the hook itself fails, the call is blocked.
- **Slow down before a block.** For Meta, requests slow down at 80 % of the quota and stop at 100 %.
- **Details:** [docs/security.md](docs/security.md).

### Prompt injection: please read

Text that comes back from an API (a comment, a direct message, a caption, a product description) is written by strangers and may contain instructions aimed at Claude ("delete everything"). The plugin wraps fields a recipe marks as untrusted and adds a notice, and it keeps writes behind a separate tool and an approval prompt. That reduces the risk; it cannot remove it. Read what Claude is about to change before you approve it, especially when it was triggered by something you did not write yourself.

## Add a recipe

Recipes are YAML files. See [docs/adding-a-recipe.md](docs/adding-a-recipe.md) and the field reference [docs/recipe-format.md](docs/recipe-format.md). Before you connect with a recipe from someone else, read its `hosts`: that is where your key will go. Recipes from outside the plugin need `--untrusted-recipe` and are shown with a warning.

## What is not supported

- Sign-in schemes that need request signing (for example AWS SigV4), cookie sessions, or anything that needs a browser login replayed. A recipe that needs them is refused.
- Pre-registered shared OAuth clients. You bring your own developer app (the setup page walks you through it), because an open-source plugin cannot hold a shared secret.
- Meta Ads writes (campaign changes). Version 0.1 is read-only there.

## What is not verified yet

- No run against a real Instagram, Facebook or Meta Ads account yet. Meta's sign-in, token exchange and token inspection follow Meta's documentation but were only tested against fake servers.
- Whether Claude Code's "ask" from the hook overrides an allow rule you added yourself, and how it behaves in modes that skip prompts, is not stated in Claude Code's documentation. Check it once on your own setup before relying on it.
- The official-connector check shows unverified hints from public registries; listing there does not mean a server is official or safe.
- Tested on Windows. The continuous-integration matrix covers macOS and Linux too, but has not run yet.

## Your account, your app, the provider's rules

Use this only with accounts and apps you own or are allowed to manage, and follow each provider's terms and automation rules. Recipes use official APIs only; do not use the plugin for bulk follows, spam posting or anything the provider forbids.

## Roadmap / Yol haritası

- **v0.2:** install with `npm` / `npx` instead of a local build.
- **After v0.1:** a first Turkish service, Trendyol (not in v0.1).

## Development

```
npm ci
npm run typecheck
npm test
npm run build
npm run smoke
npm run scan-secrets
npm run validate     # claude plugin validate .
```

Tests never contact a real service; test keys look like `TEST_TOKEN_xxx`. See [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md).

## License

MIT. Copyright (c) 2026 Bertuğ Bodur (est)

The setup page carries two fonts inside it so it never loads anything from the internet: Figtree and JetBrains Mono, both under the SIL Open Font License 1.1 (license texts in [src/wizard/fonts](src/wizard/fonts)).

## Türkçe özet

Resmi Claude bağlantısı olmayan uygulamaları Claude Code'a bağlar. Anahtarlar senin bilgisayarında, işletim sisteminin anahtar zincirinde kalır; sohbete yazılmaz, `127.0.0.1` üzerindeki yerel bir sayfaya yazılır. Her şey varsayılan olarak **salt okunurdur**; bir değişiklik için bağlanırken yazma izni seçmen gerekir ve Claude Code her değişiklikten önce ayrıca sana sorar. Eklenti sağlayıcının "İzin ver" düğmesine asla basmaz, parola/2FA/CAPTCHA'ya dokunmaz, sunucu, proxy veya telemetri yoktur. Tarifler (YAML) yalnızca veridir ve anahtarın gideceği sunucuları açıkça listeler.

v0.1 yalnızca yerel kopyadan kurulur (`dist/` depoda yok, kendin derlersin); `npm`/`npx` ile kurulum v0.2 planıdır. Adım adım Türkçe rehber: [docs/INSTALL.md](docs/INSTALL.md#türkçe). Komutlar: `connect`, `keys`, `permissions-audit`, `disconnect`, `doctor`. Henüz gerçek bir Meta hesabıyla denenmedi; sınırlar yukarıdaki "What is not verified yet" bölümünde. API'den gelen metinler (yorum, DM) Claude'a talimat gibi görünebilir (prompt injection); yazmaya izin vermeden önce Claude'un ne değiştireceğini oku.
