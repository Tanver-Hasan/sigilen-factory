import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { renderPrompt } from "../src/config.mjs";
import { LessonsAndEvalsStore } from "../src/lessons.mjs";
import { projectRules } from "../src/project-rules.mjs";

test("project rules combine the curated repo rules, the repo's own rules and recurring lessons", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-rules-"));
  try {
    const store = new LessonsAndEvalsStore(path.join(dir, "lessons.json"));
    for (const issueNumber of [1, 2]) store.addLesson("Tanver-Hasan/sigilen", { source: "pr_review", rule: "Settings saves must send only changed fields", issueNumber });
    store.addLesson("Tanver-Hasan/sigilen", { source: "pr_review", rule: "Seen only once", issueNumber: 3 });
    fs.mkdirSync(path.join(dir, "wt", ".factory"), { recursive: true });
    fs.writeFileSync(path.join(dir, "wt", ".factory", "review-rules.md"), "- Repo rule: name every vault");
    const rules = projectRules({
      repoConfig: { owner: "Tanver-Hasan", name: "Sigilen" },
      stateFile: path.join(dir, "state.json"),
      worktreePath: path.join(dir, "wt"),
    });
    assert.match(rules, /## Saving settings/, "curated rules learned from Sigilen reviews");
    assert.match(rules, /Repo rule: name every vault/, "the repo's own .factory/review-rules.md");
    assert.match(rules, /Learned automatically[\s\S]*Settings saves must send only changed fields \(seen 2×/, "recurring lessons become rules");
    assert.ok(!rules.includes("Seen only once"), "one-off findings are not rules yet");
    for (const name of ["implementer", "fixer", "verifier"]) {
      assert.match(renderPrompt(name, { PROJECT_RULES: rules }), /## Saving settings/, `${name} prompt carries the rules`);
    }
    assert.equal(projectRules({ repoConfig: { owner: "o", name: "Unknown" } }), "(no project rules yet)");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
