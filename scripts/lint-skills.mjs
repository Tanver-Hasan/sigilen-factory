#!/usr/bin/env node
// Skill linter (after Uber's skill-quality checks): every skills/*/SKILL.md has a name and a short description (loaded
// always, so ~100 tokens), a body under 500 lines, and, for workflow skills (a "## Steps" section), numbered steps that
// each name a command or a check, plus an error-recovery table ("try again" does not count).
import fs from "node:fs";
import path from "node:path";

export function lintSkill(text, name = "skill") {
  const problems = [];
  const fm = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!fm) return [`${name}: missing frontmatter (name, description)`];
  const field = (k) => (new RegExp(`^${k}:\\s*(.+)$`, "m").exec(fm[1]) || [])[1]?.trim() || "";
  if (!field("name")) problems.push(`${name}: frontmatter has no name`);
  const description = field("description");
  if (!description) problems.push(`${name}: frontmatter has no description`);
  else if (description.length > 400) problems.push(`${name}: description is ${description.length} characters (keep it under 400; it is always loaded)`);
  const body = text.slice(fm[0].length);
  if (body.split("\n").length > 500) problems.push(`${name}: body is longer than 500 lines`);
  const steps = /^## Steps\n([\s\S]*?)(?=\n## |(?![\s\S]))/m.exec(body);
  if (steps) {
    const items = steps[1].split("\n").filter((l) => /^\d+\.\s/.test(l));
    if (items.length === 0) problems.push(`${name}: "## Steps" has no numbered steps`);
    items.forEach((l, i) => {
      if (!/`[^`]+`|Check:/.test(l)) problems.push(`${name}: step ${i + 1} names no command and no check`);
    });
    const recovery = /^## Error recovery\n([\s\S]*?)(?=\n## |(?![\s\S]))/m.exec(body);
    if (!recovery || !/^\|.+\|.+\|/m.test(recovery[1])) problems.push(`${name}: no "## Error recovery" table`);
    else if (/\|\s*(try again|retry)\s*\|/i.test(recovery[1])) problems.push(`${name}: "try again" is not a fix in the error-recovery table`);
  }
  return problems;
}

export function lintSkillsDir(dir) {
  const problems = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = path.join(dir, entry.name, "SKILL.md");
    if (!fs.existsSync(file)) {
      problems.push(`${entry.name}: no SKILL.md`);
      continue;
    }
    problems.push(...lintSkill(fs.readFileSync(file, "utf8"), entry.name));
  }
  return problems;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const problems = lintSkillsDir(path.resolve("skills"));
  for (const p of problems) console.error(`lint-skills: ${p}`);
  console.log(problems.length ? `lint-skills: ${problems.length} problem(s)` : "lint-skills: all skills pass");
  process.exit(problems.length ? 1 : 0);
}
