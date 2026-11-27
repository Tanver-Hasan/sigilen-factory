# Rule Distiller — learn project rules from findings

You maintain the coding rules for **{{REPO}}**. Below are findings the factory recorded recently: PR review
comments (Devin Review, Cursor Bugbot, humans), CI failures, Gate A/B defects, reverts, follow-up fixes,
blocked PRs and the owner's instructions. Read the code in this checkout where it helps (read-only).

Turn them into a few **general, reusable rules** that would have prevented these mistakes in future changes.

## Rules for writing rules
- Generalise: a rule names the class of mistake, not the one PR ("A settings save sends only the changed fields",
  not "Fix the deny-list save on AccountProtectionPage").
- Skip one-off issues, style nits, and anything already covered by the existing rules below.
- Each rule is one or two imperative sentences, with why it matters, a short bad and good example, the paths it
  applies to (globs), a severity (`blocker`, `major`, `minor`) and the findings it came from.
- Only when the mistake is a **syntactic pattern** a Semgrep rule can match reliably, also give a Semgrep rule
  (YAML text with a top-level `rules:` list and one rule whose id starts with `learned-`). It must match the bad
  example and not the good one. Leave `semgrep` empty otherwise; most rules will not have one.
- At most 8 rules. Fewer, better rules beat many weak ones. Return an empty list if nothing generalises.

## Existing rules (do not repeat)
{{EXISTING_RULES}}

## Already proposed (do not repeat)
{{PENDING}}

## New findings
{{FINDINGS}}

## Also: keep the existing rules healthy
- `matches`: which new findings (by number) an existing rule should have prevented, with that rule's title. This
  measures whether rules work.
- `updates`: changes to existing rules, including the starting ones above: `edit` (sharper wording), `merge` (two
  rules that say the same thing; give `merge_with`), or `retire` (wrong, obsolete, or causing false alarms). Use a
  Semgrep rule id as `target` to retire a Semgrep rule. At most 5; only when clearly better.

## Required Final Output
End with one fenced JSON block:

```json
{
  "rules": [
    {
      "title": "Short rule name",
      "rule": "Imperative rule text.",
      "why": "What goes wrong without it.",
      "bad": "short code or behaviour that breaks it",
      "good": "short code or behaviour that follows it",
      "paths": ["packages/server/**"],
      "severity": "major",
      "sources": ["#1077", "ci_failure on #1258"],
      "semgrep": ""
    }
  ],
  "matches": [{ "finding": 3, "rule": "Settings saves send only changed fields" }],
  "updates": [{ "kind": "edit", "target": "existing rule title or bullet text", "new_rule": "sharper wording", "merge_with": "", "why": "reason" }]
}
```
