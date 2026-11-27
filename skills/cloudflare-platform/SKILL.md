---
name: cloudflare-platform
description: Cloudflare platform guidance for VerifyX using the official `cf` CLI, `wrangler`, and Cloudflare MCP servers (Workers, D1, Durable Objects, KV, Queues, WAF, Turnstile, Observability). Use when implementing Cloudflare changes or inspecting deployed VerifyX Workers.
---

# Cloudflare Platform & `cf` CLI Skill (VerifyX)

## CLI Selection
- Use **`cf`** (Cloudflare's unified agentic CLI, outputs JSON by default) for account-level API queries, documentation search, and deployed resource inspection:
  - `cf cli search <keywords>` — discover exact subcommands for any Cloudflare product (Workers, D1, KV, Queues, WAF, Turnstile, DNS, Observability).
  - `cf docs search "<query>"` — search up-to-date Cloudflare developer documentation from the terminal.
- Use **`wrangler`** only for local dev or reading existing `wrangler.*.toml` configs in VerifyX (VerifyX currently stores Worker configs in `wrangler.*.toml`).

## Strict Read-Only Safety Rule (Mandatory)
- **NEVER** run `cf deploy`, `wrangler deploy`, `wrangler secret put`, `cf workers deploy`, or remote D1 write migrations (`--remote`) from a factory worker. Production deploys go through GitHub Actions (`deploy.yml`, `deploy-signer.yml`, `deploy-vault.yml`) after PR merge.
- Only use **read-only** `cf` / Cloudflare MCP calls with `CLOUDFLARE_READONLY_API_TOKEN` to inspect deployments, script versions, bindings, routes, WAF rules, and Workers Observability logs.
- The Cloudflare API MCP server is code mode at `https://mcp.cloudflare.com/mcp`. Discover endpoints with `search()`, then call them with `execute()` and `cloudflare.request()`. Do not expect one MCP tool per API endpoint.

## VerifyX Worker Fleet & Two-Vault Separation
- **Core Workers:** `verifyx-platform-idp` (`idp.verify.tanver.xyz`), `verifyx-customer-auth` (`{tenant}.verifyx.tanver.xyz`), `verifyx-customer-cp` (`api.verify.tanver.xyz`), `verifyx-operator-cp` (`api.ninjapanel.verifyx.tanver.xyz`), `verifyx-agent-core`, `verifyx-agent-gateway` (`agt.verifyx.tanver.xyz`).
- **Two Separate KMS Vaults (never mix):**
  - `verifyx-signer` (`packages/signer`) — tenant token signing keys (ES256, ML-DSA-65), JWKS, `kid`, key rotation.
  - `verifyx-vault` (`packages/vault`) — external provider credentials, agent grants, proxy `fetchVia`, captcha/MFA secrets.
- **Wrangler Production Guardrails:** Keep `workers_dev = false`, `preview_urls = false`, and `[observability]` logs + traces enabled in every production config. Never use `ctx.passThroughOnException()` on auth/security Workers.
