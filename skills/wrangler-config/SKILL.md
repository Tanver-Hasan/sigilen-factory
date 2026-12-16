---
name: wrangler-config
description: Change a Sigilen wrangler configuration safely (workers_dev and preview_urls off in production, observability on, no secrets in config). Use when a change touches wrangler*.toml.
---

# Change a wrangler configuration

## Steps
1. Open the exact file you change (`git ls-files '*wrangler*.toml'`). Check: you edit only the Worker the issue names.
2. Keep `workers_dev = false`, `preview_urls = false` and the `[observability]` block in production configs. Check: `git diff` shows none of them removed.
3. Put no secret or token in the file; secrets are bound outside it. Check: `git diff | grep -iE 'secret|token|key ='` shows nothing new.
4. Run the package's tests and typecheck: `pnpm --filter <pkg> test && pnpm --filter <pkg> typecheck`. Check: both pass.

## Error recovery
| Failure | Fix |
|---|---|
| A route conflicts with another Worker | Use a more specific route on the owning Worker; never a wildcard over another's host |
| The change needs a new binding | Add it to every environment the Worker deploys to, and say so in the summary |
| A deploy command seems needed | Do not deploy; list it under follow_ups |
