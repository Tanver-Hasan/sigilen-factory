# Plan the fix for an independent review (read-only)

You are planning, not coding. Issue #{{ISSUE_NUMBER}}: {{ISSUE_TITLE}}

An independent verifier rejected the change in this checkout. Its verdict:

{{FAILURE_DETAILS}}

Read the code in this checkout (read-only) and work out the fix that removes the cause, not the one line it cites:

1. **Root cause:** what kind of mistake is this (e.g. "replica reads are a deny-list, so every unlisted enforcement read is exposed"), in one or two sentences.
2. **Every instance:** search the codebase for all places with the same pattern, not only the cited file and line. List them.
3. **Approach:** the design change that fixes all of them. Prefer fail-closed, allow-list designs for security decisions. Keep the change within the issue's scope.
4. **Tests:** the exact tests that must fail before the fix and pass after it, one per finding and per instance class.
5. **Threat model / docs:** what must change so they describe the code truthfully (an entry is "mitigated" only for what the tests prove; list remaining gaps).
6. **Owner decision:** set `needsOwnerDecision` to true only when the fix requires a choice the issue does not make (scope, product behaviour, a security policy trade-off). Otherwise false.

Project rules:

{{PROJECT_RULES}}

Issue description:

{{ISSUE_BODY}}

End with one JSON object and nothing after it:

```json
{"rootCause": "...", "instances": ["file:line - why"], "approach": "...", "tests": ["..."], "threatModel": "...", "needsOwnerDecision": false, "ownerQuestion": ""}
```
