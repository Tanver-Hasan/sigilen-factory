---
name: typescript-codex
description: Strict TypeScript coding standards and verification workflow for VerifyX monorepo packages (Zod 3 on Workers, boundary validation, typed D1 rows, Vite+ tooling, Oxlint/Oxfmt, codex audit). Use whenever writing or reviewing TypeScript in VerifyX, verifyx-playground, or verifyx-www.
---

# TypeScript Codex Skill (VerifyX)

## Forbidden Patterns (`packages/*/src`)
- **Zero** `any`, `as any`, non-null assertions (`!`), `as unknown as`, `@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`, or `oxlint-disable` / `eslint-disable`.
- Narrow unknown values with type guards or Zod schemas.
- `document.querySelectorAll` returns `Element` — narrow with `instanceof HTMLElement`, never cast.

## Boundary Validation & Schemas
- Validate all external HTTP input at boundaries using `parseInput` / `parseJsonBody` from `@oauth2-server/validation`, or `@hono/zod-openapi` with `c.req.valid("json" | "param" | "form")`.
- Keep Workers on **Zod 3** (`@hono/zod-openapi` requires Zod 3). Never add Zod to `@oauth2-server/core`.
- Type D1 rows with explicit TypeScript interfaces + row-mapping helpers — never `.first() as any`.
- All tenant user reads/writes on a tenant Worker must go through `openTenantUserStorage` (`packages/server/src/lib/tenant-user-directory.ts`), never raw `env.DB`.

## HTTP, Security & Observability
- Every external `fetch` requires an explicit timeout (`AbortSignal.timeout(...)`); outbound fetches carrying secrets must use `fetchSecure` / `fetchWithTimeout` from `@oauth2-server/validation`.
- Structured JSON logs via `@oauth2-server/observability` (`{ event: "snake_case", ...fields }`), never interpolated strings, never empty `catch`, never log tokens/passwords/cookies/JWTs/PII.

## Toolchain & Verification
- Tests run via Vite+ (`vp test` / Vitest 5); import test APIs from `vite-plus/test`. Put JSX-free testable logic in `.ts` files (`*.test.tsx` is not collected).
- Always pass:
  - `pnpm --filter <pkg> typecheck`
  - `pnpm --filter <pkg> test`
  - `vp lint <changed files>` and `vp fmt --check <changed files>`
  - `pnpm audit:codex` and `pnpm audit:security`
  - Never raise counts in `scripts/ci-audit-baseline.json` or weaken `tsconfig.base.json`.
