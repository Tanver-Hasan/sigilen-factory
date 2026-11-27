import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { lintPlan } from "../src/plan-lint.mjs";
import { publishPlanToGitHub, refinePlan } from "../src/planner.mjs";
import { installFakeGh } from "./helpers/fake-gh.mjs";

const good = (id, files, deps = []) => ({
  id,
  title: `[P2] ${id}`,
  labels: ["enhancement", "priority:P2"],
  depends_on: deps,
  body: `## Context\nx\n## Acceptance criteria\n- [ ] one\n- [ ] two\n## Relevant files\n${files.map((f) => `- \`${f}\``).join("\n")}`,
});

test("plan checks catch missing files, bad dependencies, cycles, migration clashes and parallel collisions", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "vf-plan-"));
  fs.mkdirSync(path.join(base, "src"));
  fs.mkdirSync(path.join(base, "migrations"));
  fs.writeFileSync(path.join(base, "src/a.ts"), "");
  fs.writeFileSync(path.join(base, "migrations/0007_init.sql"), "");
  try {
    const plan = {
      epic: { title: "E" },
      subtasks: [
        good("S1", ["src/a.ts"]),
        good("S2", ["src/a.ts", "src/missing.ts"]),
        good("S3", ["migrations/0005_x.sql (new)"], ["S9"]),
        { ...good("S4", ["src/a.ts"], ["S5"]) },
        { ...good("S5", ["src/a.ts"], ["S4"]) },
      ],
    };
    plan.subtasks[2].body = plan.subtasks[2].body.replace("`migrations/0005_x.sql (new)`", "`migrations/0005_x.sql` (new)");
    const { errors, warnings, waves } = lintPlan(plan, { basePath: base });
    const text = errors.map((e) => `${e.subtask}: ${e.message}`).join("\n");
    assert.match(text, /S2: File not found in the repo: src\/missing\.ts/);
    assert.match(text, /S3: Depends on unknown subtask S9/);
    assert.match(text, /S3: New migration 5 must be numbered after the latest existing one \(7\)/);
    assert.match(text, /S4: Dependency cycle/);
    assert.ok(warnings.some((w) => w.subtask === "S2" && /parallel with S1/.test(w.message)));
    assert.deepEqual(waves[0], ["S1", "S2", "S3"], "unknown dependencies are reported as errors, not used for waves");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("the planner repairs plans that fail the checks, then an independent review can request one revision", async () => {
  const broken = { epic: { title: "E" }, subtasks: [{ id: "S1", title: "[P2] a", labels: ["priority:P2"], depends_on: [], body: "no criteria" }] };
  const fixed = { epic: { title: "E" }, subtasks: [good("S1", ["src/new.ts (new)"])] };
  fixed.subtasks[0].body = fixed.subtasks[0].body.replace("`src/new.ts (new)`", "`src/new.ts` (new)");
  const prompts = [];
  const prev = process.env.FACTORY_PLAN_REVIEW;
  process.env.FACTORY_PLAN_REVIEW = "false";
  try {
    const out = await refinePlan({
      plan: broken,
      basePath: null,
      plannerDriver: "claude",
      config: { runtime: {} },
      invoke: async (prompt) => {
        prompts.push(prompt);
        return { ok: true, stdout: "```json\n" + JSON.stringify(fixed) + "\n```" };
      },
    });
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /Acceptance criteria/);
    assert.equal(out.lint.errors.length, 0);
    assert.equal(out.plan.subtasks[0].body, fixed.subtasks[0].body);
  } finally {
    if (prev === undefined) delete process.env.FACTORY_PLAN_REVIEW;
    else process.env.FACTORY_PLAN_REVIEW = prev;
  }
});

test("publishing is resumable: issues already created for this plan are reused, not duplicated", async () => {
  const fakeGh = installFakeGh({
    issueList: [{ number: 40, url: "https://github.com/o/r/issues/40", body: "Epic\n<!-- factory-plan:p1:epic -->" }, { number: 41, url: "https://github.com/o/r/issues/41", body: "S1\n<!-- factory-plan:p1:S1 -->" }],
  });
  try {
    const created = await publishPlanToGitHub({
      repoConfig: { owner: "o", name: "r" },
      plan: { planId: "p1", epic: { title: "E" }, subtasks: [good("S1", ["src/a.ts"]), good("S2", ["src/b.ts"], ["S1"])] },
    });
    const creates = fakeGh.calls().filter((c) => c[0] === "issue" && c[1] === "create");
    assert.equal(creates.length, 1, "only the missing subtask is created");
    assert.equal(created.epic.number, 40);
    assert.deepEqual(created.subtasks.map((st) => st.number), [41, 999]);
    assert.ok(creates[0].join(" ").includes("<!-- factory-plan:p1:S2 -->"));
    assert.ok(creates[0].join(" ").includes("- #41"), "dependency rewritten to the reused issue number");
  } finally {
    fakeGh.restore();
  }
});

test("plans update existing issues in place (plan section + labels, title kept) instead of duplicating them", async () => {
  const { mergePlanSection } = await import("../src/planner.mjs");
  const fakeGh = installFakeGh({
    issues: {
      41: { number: 41, title: "Owner's title", body: "Owner's description.", state: "OPEN", url: "https://github.com/o/r/issues/41" },
      42: { number: 42, title: "Old", body: "x", state: "CLOSED", url: "https://github.com/o/r/issues/42" },
      50: { number: 50, title: "Existing epic", body: "Epic notes.", state: "OPEN", url: "https://github.com/o/r/issues/50" },
    },
  });
  try {
    const created = await publishPlanToGitHub({
      repoConfig: { owner: "o", name: "r" },
      plan: {
        planId: "p2",
        epic: { title: "E", existing_issue: 50 },
        subtasks: [
          { ...good("S1", ["src/a.ts"]), existing_issue: 41 },
          { ...good("S2", ["src/b.ts"], ["S1"]), existing_issue: 42 },
          good("S3", ["src/c.ts"], ["S1"]),
        ],
      },
    });
    const calls = fakeGh.calls();
    const creates = calls.filter((c) => c[0] === "issue" && c[1] === "create");
    assert.equal(creates.length, 1, "only S3 is a new issue; the epic and S1 are reused");
    assert.ok(creates[0].join(" ").includes("- #41"), "S3's dependency points at the reused issue");
    assert.equal(created.epic.number, 50);
    assert.deepEqual(created.updated.sort(), [41, 50]);
    assert.deepEqual(created.skipped, [{ id: "S2", number: 42, reason: "issue is closed" }]);
    const body41 = calls.find((c) => c[0] === "__body__" && c[1] === "41")[2];
    assert.match(body41, /^Owner's description\./, "the owner's text is kept first");
    assert.match(body41, /<!-- factory-plan:p2:S1 -->\n## Plan \(Research & Plan\)/);
    assert.ok(!calls.some((c) => c[0] === "issue" && c[1] === "edit" && c.includes("--title")), "titles are never changed");
    assert.ok(calls.some((c) => c[0] === "issue" && c[1] === "edit" && c[2] === "41" && c.includes("--add-label")));
    const twice = mergePlanSection(mergePlanSection("Notes", { planId: "a", key: "S1", text: "v1" }), { planId: "b", key: "S1", text: "v2" });
    assert.equal((twice.match(/## Plan \(Research & Plan\)/g) || []).length, 1, "re-publishing replaces the section");
    assert.match(twice, /v2/);
  } finally {
    fakeGh.restore();
  }
});
