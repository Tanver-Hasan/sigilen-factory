---
name: resolve-review-threads
description: Address pull request review findings (Gate B, Cursor Bugbot, Devin Review, people) by fixing every genuine finding with a test and explaining false positives. Use when fixing review defects.
---

# Resolve review findings

## Steps
1. List every finding with its file:line and what it asks for. Check: none is skipped.
2. For each, decide: genuine or false positive. Check: each has a one-line reason.
3. For a genuine finding, look for the same pattern elsewhere: `git grep -n '<pattern>' -- packages`. Fix every instance, not only the cited line. Check: the grep shows no remaining instance.
4. Add or update a test that fails without the fix. Run it. Check: it passes with the fix.
5. For a false positive, write the reason in the summary (the factory replies on the thread). Check: the reason names the code that makes it safe.

## Error recovery
| Failure | Fix |
|---|---|
| The finding needs a design decision | Implement the fail-closed option and list the decision in decision_needed |
| Fixing it breaks another test | Fix the other test only if it encoded the bug; otherwise rethink the fix |
| The finding is about a file outside the issue | Fix it only if your change caused it; otherwise list it in follow_ups |
