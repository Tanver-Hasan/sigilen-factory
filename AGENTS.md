# AGENTS.md — verifyx-factory

## Verify every change
```bash
npm ci
npm run typecheck   # TypeScript 7 (tsc --noEmit): server + web/tsconfig.json (Control UI)
npm test            # node --test test/*.test.mjs (no network; uses temp git repos and fake CLIs)
npm run build       # vite build -> dist/server.mjs + dist/web
```

## Conventions
- Server logic is plain ESM JavaScript (`src/**/*.mjs`) checked through JSDoc types; `src/**/*.ts`
  and `web/` are TypeScript. When a `.mjs` export takes options with `null`/`[]`/`{}` defaults,
  give it a JSDoc `@param` type, otherwise TS 7 infers those literal types for `.ts` callers.
- A one-off `npx tsc --noEmit --checkJs` is noisy but useful for spotting real bugs in `.mjs`
  (undefined names, impossible comparisons). It is not part of `npm run typecheck`.
- Tests use `node:test` + `node:assert/strict`. GitHub is faked with `test/helpers/fake-gh.mjs`
  (a fixture-driven `gh` on PATH); agent CLIs are faked with small scripts on PATH or an injected
  `sandboxRunner`/`agentInvoker`.
- Use `openStateStore(path)` (never `new StateStore(path)`) inside the server process so all
  writers share one in-memory state.
- Measure worktree changes with `getDiffSummary` (merge-base based), not `git diff origin/<main>`.

- Runtime: Node 26 (`.nvmrc`, Docker images, CI). `.npmrc` sets `min-release-age=7`.
- Models: no API keys. Flue's model is `factory-cli/*` (`src/flue/cli-provider.ts`, registered with `setProvider()` in `src/app.ts`); every call runs a CLI with its OAuth login via `invokeAgent`. Test it with an injected `run` and `createModels()` from `@earendil-works/pi-ai`.
- State: `src/state.mjs` is SQLite (`node:sqlite`); keep using `openStateStore()` / `upsertItem()`; never write state files directly.
- Execution modes: `local`, `docker`, `sbx` (`src/drivers/sbx.mjs`, host bridge `scripts/sbx-bridge.mjs`, fake CLI `test/helpers/fake-sbx.mjs`).
- Building blocks: `src/resilience.mjs` (retry/backoff), `src/coalesce.mjs` (non-overlapping runs),
  `src/race.mjs` (first-winner race), `src/lead-time.mjs` (stage metrics), `src/untrusted-text.mjs`
  (strip hidden text, trusted authors). Record pipeline milestones with `state.markStage()`.

## Smoke-testing the server locally
```bash
npm run build
PORT=3917 FACTORY_AUTO_PROBE=false FACTORY_CRON_ENABLED=false FACTORY_MAINTAIN_CRON_ENABLED=false \
FACTORY_LESSONS_CONSOLIDATE_CRON=false FACTORY_INFLIGHT_POLL_SEC=0 FACTORY_EXECUTION_MODE=local \
FACTORY_STATE_FILE=/tmp/vf-smoke/state.json FLUE_DB_PATH=/tmp/vf-smoke/flue.db node dist/server.mjs
```
