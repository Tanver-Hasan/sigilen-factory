# Owner decisions

These issues in **{{REPO}}** are waiting for the owner. For each, the owner's latest comment is below. Classify
what the owner decided, using only what the comment says.

{{ISSUES}}

Decisions:
- `approve`: the owner approved building it (possibly with instructions or constraints).
- `defer`: the owner said not now, not approved, deferred, or out of scope for now.
- `close`: the owner explicitly said to close it (duplicate, done, will not do).
- `question`: no decision yet (the owner asked something, or the comment is only information).

End with one fenced JSON block:

```json
{ "decisions": [ { "number": 1139, "decision": "defer", "reason": "Not approved: the plan catalog has no request-unit quota." } ] }
```
