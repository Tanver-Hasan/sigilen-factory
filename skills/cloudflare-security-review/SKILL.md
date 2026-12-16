---
name: cloudflare-security-review
description: 6-phase Cloudflare security-audit-skill (https://github.com/cloudflare/security-audit-skill) tailored for Cloudflare Workers, Durable Objects, D1/KV bindings, and Sigilen OAuth/OIDC/Agent boundaries. Enforces Hunter != Independent Verifier falsification to eliminate false positives.
---

# Cloudflare Security Audit Skill (6-Phase Hunter → Independent Verifier)

Derived from [cloudflare/security-audit-skill](https://github.com/cloudflare/security-audit-skill). Follow all 6 phases strictly in **read-only** mode so false positives are falsified before reporting:

## Phase 1 — Reconnaissance & Coverage Ledger
- Map target architecture, trust boundaries, entry points (HTTP routes, Workers, Durable Objects, Queues, Cron, MCP/A2A), and sensitive stores (D1, KV, R2, Vault/Signer).
- Build an explicit coverage ledger of every security-critical unit in scope.

## Phase 2 — Coverage-Led Vulnerability Hunting
Systematically audit every ledger unit across Cloudflare & Sigilen attack classes:
1. **Tenant & Binding Isolation (Workers / D1 / KV / DO):** Every query/key/DO ID MUST be scoped to verified `tenant_id`/host; zero shared mutable module-level state across requests in an isolate; no exposed internal bindings/routes in `wrangler.toml`.
2. **OAuth 2.0 / OIDC / Cross-Boundary Agent Auth:** Fail closed on `aud`, `iss`, `exp`, `scope`, and delegation (`act`/OBO); enforce strict separation between human admin callers and delegated agent callers.
3. **Secret Hygiene & SSRF / Egress:** Zero hardcoded secrets or PII in logs/errors; constant-time comparisons (`timingSafeEqual`); strict URL allowlisting blocking loopback, link-local (`169.254.169.254`), and private CIDRs.
4. **LLM & Prompt Injection Surfaces:** Untrusted external inputs must never alter privileged tool permissions or bypass approval gates.
5. **Supply Chain & Repo Integrity (VoidZero / pnpm 12):** Reject unauthorized edits to `pnpm-workspace.yaml`, `.npmrc`, `.mcp.json`, or `preinstall`/`postinstall` scripts.

## Phase 3 — Independent Candidate Validation (Falsification)
- **Golden Rule:** The agent that discovers a candidate vulnerability MUST NOT be the final validator.
- An independent verifier attempts to **disprove/falsify** every candidate by checking actual call paths, guards, middleware, and tests.

## Phase 4–6 — Structured Target-Neutral Report
Classify every finding into exactly one bucket:
- **`CONFIRMED`** — Verified exploitable or policy-violating with exact `file:line`, attack path, impact, and concrete fix.
- **`NEEDS_VALIDATION`** — Plausible risk that requires runtime/config verification outside static source.
- **`REJECTED`** — Disproved by independent falsification (state the exact guard/line that mitigates it).
