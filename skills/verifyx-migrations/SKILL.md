---
name: verifyx-migrations
description: Add a D1 migration to VerifyX safely (next free number, never edit an applied migration, tenant_id on per-tenant tables). Use when a change needs a schema change.
---

# Add a D1 migration

## Steps
1. Find the next free number: `ls migrations | sort | tail -3` and `git fetch origin main && git ls-tree --name-only origin/main migrations | sort | tail -3`. Check: your number is higher than both.
2. Create one new file `migrations/NNNN_short_name.sql`. Never edit an existing migration. Check: `git diff --name-status migrations` shows only an added file.
3. A new per-tenant table has a `tenant_id` column and an entry in TENANT_SCOPED_TABLES. Check: `git grep -n TENANT_SCOPED_TABLES packages/server/src/lib/tenant-scope.ts` includes it.
4. Run the migration check: `node scripts/check-migration-numbers.mjs`. Check: it passes.

## Error recovery
| Failure | Fix |
|---|---|
| The number is taken on main | Rename your file to the next free number and re-run the check |
| A test lists every migration file | Add yours to that list in the same change |
| The table must not be tenant-scoped | Say why in the summary and in the threat model |
