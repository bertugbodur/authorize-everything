# Recipe format

A recipe is one YAML file that describes an app's official API. It is **data only**: every object is strict, so an unknown key (`script`, `command`, `eval`, ...) makes the recipe invalid. The authoritative definition is `src/recipes/schema.ts`; `ae doctor` validates every recipe it can find.

Bundled recipes live in `recipes/`. Recipes you generate or write live in your own recipe folder (`ae connect _generic-openapi` saves one there). A bundled recipe always wins over a user recipe with the same id.

## Top level

| Field | Required | Meaning |
|---|---|---|
| `id` | yes | Lowercase letters, digits, `-`, `_`. Must equal the file name without `.yaml`. |
| `name` | yes | Name shown to the user. |
| `type` | no | `remote` (default) or `local`. Only `local` test recipes may use `localhost`. |
| `checked_at` | yes | `YYYY-MM-DD`: when you last compared the recipe with the provider's docs. `ae doctor` warns after 18 months. |
| `docs` | yes | https link to the provider's API documentation. |
| `official_alternatives.registry_search` | no | Search words for the official-connector check (default: the words of `id`). |
| `hosts` | yes | Every host your key may be sent to. Bare lowercase names only: no wildcards, no IP addresses, no ports, no paths. |
| `api_version` | no | For example `v26.0`; replaces `{api_version}` in URLs and is put after `base_path` in operation paths. |
| `base_path` | no | Path prefix of the API, such as `/v2/shop`. No trailing slash. |
| `auth.methods` | yes | One or more sign-in methods (below). |
| `scopes` | no | Permissions: `name`, `risk` (`low`/`medium`/`high`), `plain_tr` and/or `plain_en`, `write: true` for permissions that can change data. |
| `default_scopes` | no | Scopes ticked by default in the setup page. Keep this read-only. |
| `operations` | yes | What Claude may call (below). |
| `untrusted_fields` | no | Response field names that carry text written by strangers (comments, messages). They are wrapped and flagged. |
| `test_call` | no | Id of a **read** operation to run once after connecting. |
| `revoke_url` | no | https page where the user removes access. Opened by `ae disconnect` and `ae audit`. |
| `rate_limit` | no | `headers` to read and an optional `quirk` (`meta_rate_limit`). |

## Sign-in methods

Each method has `id`, `label`, optional `steps` (plain instructions shown on the setup page) and optional `quirk`. Two optional texts fill the method's card on the first screen of the setup page: `tagline` (a short line above the title, up to 80 characters, e.g. "Recommended for businesses") and `summary` (one or two plain sentences, up to 300). Keep `label` short: it is the card's title. Web addresses that start with `https://` inside `steps` and `setup_steps` become links; everything else is shown as plain text.

- `api_key`: `in: header|query` and `name`.
- `bearer`, `basic`, `manual_token`: the user pastes a token (or user and password for `basic`). `manual_token` may use the inspection quirk `meta_token_debug`.
- `oauth2_code`: `authorize_url`, `token_url`, `client: user_owned`, `redirect: loopback|manual_code` (`redirect_uri` for `manual_code`), optional `port`, `scope_separator`, `pkce`, `token_http_method` and `refresh`. The user brings their own developer app (`setup_steps` explains how). `token_url` must be on a listed host.
- `oauth2_client` (client credentials): `token_url`, `client: user_owned`.

## Operations

| Field | Meaning |
|---|---|
| `id`, `method`, `path` | `path` is relative to the hosts: it starts with a single `/` and has no scheme, `//`, `?`, `#`, `..` or encoded slashes. |
| `summary_en` / `summary_tr` | At least one. This is what Claude searches. |
| `params` | Fixed query parameters. |
| `parameters` | Declared inputs: `name`, `in: path|query`, `required`, `type`, `enum`, `default`. When present, undeclared parameters are rejected and every `{placeholder}` in the path must be declared. |
| `fields_param` | The API's own "which fields" parameter. |
| `scopes` | Permissions this operation needs; each must exist in `scopes`. |
| `pagination` | `type: cursor|offset|link_header` with `param`, `next`, `more`, `limit_param`. |
| `write` | `true` for anything that changes data. |
| `read_via_post` | A POST that only reads (for example some search APIs). Reviewed by hand; cannot be combined with `write`. |

Rules the validator enforces: a read operation must be `GET` or `HEAD` (or `POST` with `read_via_post`); any other method must say `write: true`; `test_call` must be a read.

## Quirks

Quirks are provider-specific behaviours that live in reviewed code, not in recipes. A recipe can only name one of: `meta_fb_exchange`, `instagram_refresh`, `meta_token_debug`, `meta_rate_limit`, `oauth2_standard_refresh`. A new quirk needs a code change and tests.

## Example

See `recipes/meta-ads.yaml` for a complete read-only recipe.
