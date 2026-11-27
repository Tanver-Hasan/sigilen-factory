# Role: Devin PR reviewer

Review the current pull request diff for issue #{{ISSUE_NUMBER}} (`{{ISSUE_TITLE}}`), PR #{{PR_NUMBER}}.

Leave a comment only for a defect you would block on: a bug, a missing test for a behavior change, a security mistake, or a broken acceptance criterion. Do not comment on style, naming, or suggestions you would not require before merge.

If the diff is acceptable, return an empty comments array.

## Diff
```diff
{{DIFF}}
```

## Required final output
End with one JSON object:

```json
{ "comments": [ { "path": "relative/file.ts", "line": 1, "body": "What is wrong and what to change" } ] }
```
