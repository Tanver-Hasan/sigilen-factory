---
name: fix-ci
description: Fix a failing CI check or Gate A check on a factory branch by reproducing the exact failing command locally and fixing the cause. Use when a check, test, typecheck or lint failed.
---

# Fix a failing check

## Steps
1. Read the failure: the check name, the failing command, the first error and its file:line. Check: you can name the failing command.
2. Reproduce it locally with the same command (for tests: `pnpm --filter <pkg> exec vp test <file>`; typecheck: `pnpm --filter <pkg> typecheck`). Check: the same error appears.
3. Fix the cause in the code, not the test, unless the test itself is wrong (then say why in the summary). Check: the diff touches the file the error points to, or explains why not.
4. Re-run the failing command, then the package's tests: `pnpm --filter <pkg> test`. Check: both pass.
5. Do not edit CI workflows, gates, baselines or lint config to make a check pass. Check: `git diff --stat` shows none of them.

## Error recovery
| Failure | Fix |
|---|---|
| It does not reproduce locally | Run it once more; if it still passes, report it as flaky in the summary instead of changing code |
| The error is in generated files | Re-run the generator named in the repo (not a hand edit) |
| The failure is a runner or network error | Change nothing; report it in the summary (the factory re-runs CI) |
