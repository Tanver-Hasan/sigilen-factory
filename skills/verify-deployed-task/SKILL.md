---
name: verify-deployed-task
description: Post-deployment validation runbook for verifying merged Sigilen changes on live Cloudflare Workers using read-only `cf` CLI, Cloudflare MCP, HTTP health/OIDC/JWKS probes, and security header checks. Use after a PR merges and deploys to verify production health.
---

# Verify Deployed Task Skill (Sigilen)

Use this procedure whenever asked to check or validate a deployed Sigilen service or merged PR.

## 1. Confirm Deployment Version (Read-Only)
- Use `validate_deployment` tool, `cloudflare_api` MCP (`search()` / `execute()`), or `cf` CLI (with `CLOUDFLARE_READONLY_API_TOKEN`) to verify:
  - The expected Worker script (`verifyx-hq-auth`, `verifyx-hq-cp`, `verifyx-hq-console`, `verifyx-customer-auth`, `verifyx-customer-cp`, `verifyx-customer-console`, `verifyx-operator-cp`, `verifyx-signer`, `verifyx-vault`, etc.) has a recent active deployment matching the merged commit.
  - Check GitHub Actions deploy run status via `gh run list -R Tanver-Hasan/sigilen --workflow deploy.yml --limit 5`.

## 2. Run Live Public Endpoint & Protocol Probes
- Call `validate_deployment` for the affected service(s), checking:
  - HTTP status `200` on health/discovery endpoints (`/.well-known/openid-configuration`, `/.well-known/jwks.json`, `/health`, or console root `/`).
  - Valid JSON structure for OIDC discovery (`issuer`, `jwks_uri`, `authorization_endpoint`, `token_endpoint`) and JWKS (`keys.length > 0`).
  - Required security headers present (`strict-transport-security`, `x-content-type-options: nosniff`).
  - For public journeys in `Sigilen`, verify `node scripts/smoke-journeys.mjs` passes.

## 3. Check Observability & Error Rate (Read-Only)
- When `CLOUDFLARE_READONLY_API_TOKEN` is configured, query Cloudflare Observability via `cf` CLI or `cloudflare_api` MCP for the affected Worker over the last 15–30 minutes:
  - Confirm no spike in `5xx` responses or unhandled exceptions after deploy.
  - Confirm structured logs emit cleanly with no leaked secrets/tokens.

## 4. Report Evidence
Return a concise structured verification report:
- **Service & Host** checked
- **Deploy status** (GitHub Actions run / Cloudflare version timestamp)
- **Live probe results** (status codes, latency, OIDC/JWKS/header checks)
- **Observability status** (clean vs. errors found)
- **Verdict:** `PASS` or `FAIL` (if `FAIL`, recommend opening a high-priority follow-up issue or rollback — never mutate production directly).
