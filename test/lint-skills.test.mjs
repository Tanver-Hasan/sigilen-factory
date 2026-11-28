import assert from "node:assert/strict";
import test from "node:test";
import { lintSkill, lintSkillsDir } from "../scripts/lint-skills.mjs";

test("every factory skill passes the skill linter", () => {
  assert.deepEqual(lintSkillsDir(new URL("../skills", import.meta.url).pathname), []);
});

test("the linter catches vague skills: unchecked steps, no recovery table, 'try again'", () => {
  const bad = "---\nname: x\ndescription: does x\n---\n\n## Steps\n1. Do the thing.\n2. Run `pnpm test`.\n\n## Error recovery\n| Failure | Fix |\n|---|---|\n| It fails | try again |\n";
  const problems = lintSkill(bad, "x");
  assert.ok(problems.some((p) => /step 1 names no command and no check/.test(p)));
  assert.ok(problems.some((p) => /"try again" is not a fix/.test(p)));
  assert.ok(lintSkill("no frontmatter").length === 1);
});
