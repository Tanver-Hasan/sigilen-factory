---
name: write-acceptance-tests
description: Before implementing an issue, turn each acceptance criterion into a failing test in the package that owns it, then implement until those tests pass. Use at the start of every implementation.
---

# Write acceptance tests first

## Steps
1. List the acceptance criteria from the issue, one line each. Check: every criterion has a line.
2. For each criterion, find the package and the nearest existing test file: `git ls-files 'packages/*/src/**/*.test.ts' | head -50`. Check: each criterion maps to one test file.
3. Write one test per criterion that fails today, named after the criterion. Run it: `pnpm --filter <pkg> exec vp test <file>`. Check: it fails for the right reason (missing behaviour, not a typo).
4. Implement the behaviour. Re-run the same command. Check: the new tests pass and no other test in the file fails.
5. Never weaken a criterion to make a test pass. Check: each test still asserts what its criterion says.

## Error recovery
| Failure | Fix |
|---|---|
| A criterion cannot be tested in a unit test (needs a live system) | Write the closest unit test, and list the live check under follow_ups |
| The test fails for an unrelated reason | Fix the test setup first (fixtures, imports); do not change the criterion |
| The criterion is ambiguous | Implement the safest reading, say so in the summary, and list the question in decision_needed |
