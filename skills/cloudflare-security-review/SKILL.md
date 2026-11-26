---
name: cloudflare-security-review
description: Security review checklist for Cloudflare Workers, Durable Objects, D1/KV bindings, and VerifyX OAuth/OIDC/Agent boundaries. Automatically attached to Gate B when reviewing security-sensitive PRs.
---

# Cloudflare & VerifyX Security Review Skill (Gate B-Sec)

When reviewing code changes that touch Workers, auth, tenant boundaries, bindings, or migrations, verify every applicable item below and **fail closed** on any violation:

1. **Tenant & Binding Isolation (Cloudflare Workers / D1 / KV / DO)**
   - Every D1 query, KV key, R2 object key, and Durable Object ID MUST be scoped to the verified `tenant_id` / host — never trust a client-supplied tenant ID without checking token/session binding.
   - Never share mutable module-level state across requests in a Worker isolate.
   - Verify `wrangler.toml` / `wrangler.jsonc` does not expose internal bindings, secrets, or overly broad routes.

2. **Secret & Credential Hygiene**
   - Zero hardcoded tokens, API keys, signing secrets, or PII in code, error messages, or `console.log` / structured logs.
   - Use constant-time comparison (`crypto.subtle.timingSafeEqual`) for HMACs, API keys, and webhook signatures.
   - Never pass user-controlled URLs to `fetch()` without strict host/scheme allowlisting and SSRF protection (block loopback, link-local `169.254.169.254`, private CIDRs).

3. **OAuth 2.0 / OIDC / Cross-Boundary Agent Auth**
   - Fail closed on missing/invalid scopes, audience (`aud`), issuer (`iss`), expiration (`exp`), or delegation claims (`act` / OBO).
   - Distinguish human admin callers vs. delegated agent callers explicitly — never let an agent bypass human approval gates or inadvertently inherit/fail human-only AAL checks.
   - Ensure audit events and signed decision receipts attribute the exact acting `client_id` and `actor`.

4. **Supply Chain & Repo Integrity (VoidZero / pnpm 12)**
   - Reject unapproved weakening of `pnpm-workspace.yaml` (`allowBuilds`, `minimumReleaseAgeExclude`, `overrides`), `.npmrc`, or CI security gates.
   - Reject new `preinstall`/`postinstall` lifecycle scripts or untrusted external binary downloads.

