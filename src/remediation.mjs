// Check failures carry their fix (after OpenAI's harness engineering, where linter errors include remediation text for
// the agent): the fixer is told how this kind of failure is fixed in this repository, not only what failed. A repo can
// say it per check (`"fixHint"` on a `gateACommands` entry, or `"remediation": { "<check name or regex>": "..." }` in
// its config); otherwise a built-in hint for the kind of check applies. Plain text, no model.

const DEFAULTS = [
  [/format|fmt|prettier/i, "This is formatting only. Run the repository's formatter on the files you changed (the check's own command without its check flag). Do not hand-edit whitespace, and do not touch files you did not change."],
  [/lint|eslint|oxlint/i, "Run the linter's autofix on the files you changed first, then fix what is left by changing the code. Never disable a rule, add an ignore comment or edit the lint configuration."],
  [/typecheck|tsc|types?\b/i, "Fix each type error at its source, at the file and line listed. Do not silence it with `any`, a non-null assertion, `@ts-ignore` or `@ts-expect-error`, and do not edit the TypeScript configuration."],
  [/semgrep|rules?\b/i, "Each finding is `path:line rule`. Change the code so the rule no longer matches. Use `// nosemgrep: <rule-id>` with a reason only for a finding you can show is wrong."],
  [/migration/i, "Do not renumber or edit a migration that is already on the default branch. Give the new migration the next free number and regenerate any bundle that is built from the migrations."],
  [/threat/i, "Update the threat model source for the entries this change affects, then run its render command so the generated files match; do not edit generated files by hand."],
  [/wiring/i, "The new code is not used by production code. Call it from the route, handler or component that needs it, or remove it. A helper only tests use belongs next to the tests."],
  [/size|large/i, "The change is too large for one pull request. Keep the smallest coherent slice with its tests and list the rest in `split_off`; do not squeeze it under the limit by deleting tests."],
  [/audit|codex|baseline/i, "Fix the code the audit flags. Never raise a baseline count or edit the audit's own configuration to make it pass."],
  [/test|spec|vitest|jest/i, "Run only the failing test file listed below, not the whole suite. Fix the code under test. Change a test's expectation only when the acceptance criteria show the test is wrong, and never delete or skip a test."],
];

/**
 * How to fix a failed check: the repository's own hint for it when it has one, then the built-in hint for that kind
 * of check. Returns "" when nothing applies.
 * @param {any} repoConfig
 * @param {{ name?: string } | null | undefined} failedStep
 */
export function remediationFor(repoConfig, failedStep) {
  const name = String(failedStep?.name || "");
  if (!name) return "";
  const hints = [];
  const own = (repoConfig?.gateACommands || []).find((c) => c?.name === name)?.fixHint;
  if (own) hints.push(String(own).trim());
  for (const [pattern, hint] of Object.entries(repoConfig?.remediation || {})) {
    let matches = pattern === name;
    if (!matches) {
      try {
        matches = new RegExp(pattern, "i").test(name);
      } catch {
        // a bad pattern in config never breaks the fixer
      }
    }
    if (matches && hint) hints.push(String(hint).trim());
  }
  const builtIn = DEFAULTS.find(([re]) => re.test(name));
  if (builtIn) hints.push(builtIn[1]);
  return [...new Set(hints)].filter(Boolean).join("\n").slice(0, 1500);
}

/** The section added to the fixer's failure details, or "". */
export function remediationSection(repoConfig, failedStep) {
  const text = remediationFor(repoConfig, failedStep);
  return text ? `## How this kind of failure is fixed here\n${text}` : "";
}
