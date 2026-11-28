import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { summarizeAblation } from "../src/ablation.mjs";
import { taskBriefInsight } from "../src/evals.mjs";
import { holdoutSection, listScenarios, runHoldoutScenarios } from "../src/holdout.mjs";
import { dependencySection, namedTargets, recentCommits, researchContextFor, troubledIssues, workspaceDependencies } from "../src/past-work.mjs";
import { briefReviewStats, buildTaskBrief, inBriefHoldout } from "../src/task-brief.mjs";

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, stdio: "pipe" }).toString().trim();
const write = (root, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};
const repoConfig = { owner: "o", name: "demo", defaultBranch: "main" };

function makeRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vf-past-"));
  git(root, "init", "-q", "--bare", "-b", "main", "origin.git");
  const base = path.join(root, "demo");
  git(root, "clone", "-q", path.join(root, "origin.git"), base);
  const pkg = (dir, name, deps = {}) => write(base, `packages/${dir}/package.json`, JSON.stringify({ name, dependencies: deps }));
  pkg("core", "@demo/core");
  pkg("jwt", "@demo/jwt", { "@demo/core": "workspace:*", zod: "^3" });
  pkg("server", "@demo/server", { "@demo/core": "workspace:*", "@demo/jwt": "workspace:*" });
  write(base, "packages/core/src/token.ts", "export const a = 1;\n");
  write(base, "packages/core/src/token.test.ts", "");
  write(base, "packages/server/src/index.ts", "export const s = 1;\n");
  git(base, "add", "-A");
  git(base, "commit", "-q", "-m", "init");
  write(base, "packages/core/src/token.ts", "export const a = 2;\n");
  git(base, "commit", "-q", "-am", "Tighten token lifetime checks (#41)");
  write(base, "packages/server/src/index.ts", "export const s = 2;\n");
  git(base, "commit", "-q", "-am", "Route tenant hosts through the dispatcher (#42)");
  git(base, "push", "-q", "origin", "HEAD:main");
  git(base, "fetch", "-q", "origin");
  return { root, base };
}

test("what depends on a package comes from the workspace manifests", () => {
  const r = makeRepo();
  try {
    const table = workspaceDependencies(r.base);
    assert.deepEqual(table.get("packages/core").dependents, ["packages/jwt", "packages/server"]);
    assert.deepEqual(table.get("packages/server").dependsOn, ["packages/core", "packages/jwt"]);
    const section = dependencySection(r.base, ["packages/core", "packages/server"]);
    assert.match(section, /- `packages\/core` \(`@demo\/core`\): 2 packages depend on it: `packages\/jwt`, `packages\/server`\. It depends on 0 workspace packages\. 1 test files\./);
    assert.match(section, /- `packages\/server` \(`@demo\/server`\): no other workspace package depends on it/);
    assert.equal(dependencySection(r.base, []), "");
  } finally {
    fs.rmSync(r.root, { recursive: true, force: true });
  }
});

test("past work on the code an issue names: recent commits and earlier issues that did not go straight through", async () => {
  const r = makeRepo();
  try {
    const issue = { number: 50, title: "Shorter token lifetime", body: "Change packages/core/src/token.ts; the server in packages/server must follow. Not packages/missing." };
    const targets = namedTargets(issue, r.base);
    assert.deepEqual(targets, { packages: ["packages/core", "packages/server"], files: ["packages/core/src/token.ts"] });
    const commits = await recentCommits({ checkoutPath: r.base, targets });
    assert.deepEqual(commits.map((c) => c.pr), [42, 41, null]);
    assert.equal(commits[1].subject, "Tighten token lifetime checks (#41)");

    const items = [
      { repo: "o/demo", issueNumber: 30, title: "Token rotation", stage: "blocked", reason: "Independent Verifier rejected after 2 cycles: refresh tokens were not rotated", changedFiles: ["packages/core/src/token.ts", "packages/core/src/rotate.ts"], prNumber: 31 },
      { repo: "o/demo", issueNumber: 33, title: "Clean pass", stage: "deployed", reason: "", changedFiles: ["packages/core/src/token.ts"] },
      { repo: "o/demo", issueNumber: 35, title: "Elsewhere", stage: "blocked", reason: "Gate A failed", changedFiles: ["packages/ui/src/app.tsx"] },
      { repo: "o/demo", issueNumber: 50, title: "This issue", stage: "blocked", reason: "x", changedFiles: ["packages/core/src/token.ts"] },
      { repo: "other/repo", issueNumber: 9, title: "Other repo", stage: "blocked", reason: "x", changedFiles: ["packages/core/src/token.ts"] },
    ];
    assert.deepEqual(troubledIssues({ items, repoFull: "o/demo", targets, exceptIssue: 50 }).map((t) => t.issue), [30], "only troubled issues on the same code, never this issue or another repository");

    const context = await researchContextFor({ checkoutPath: r.base, issue, repoConfig, state: { listItems: () => items } });
    assert.match(context, /## Past work on the same code/);
    assert.match(context, /Tighten token lifetime checks \(#41\)/);
    assert.match(context, /- #30 Token rotation \(blocked, PR #31\): Independent Verifier rejected after 2 cycles: refresh tokens were not rotated/);
    assert.match(context, /## What depends on the code this issue names/);
    assert.equal(await researchContextFor({ checkoutPath: r.base, issue: { number: 1, body: "No code named here." }, repoConfig }), "");

    // It reaches the research run next to the issue.
    let prompt = "";
    await buildTaskBrief({ config: { runtime: {} }, repoConfig, issue, basePath: r.base, context, extractJson: () => null, invoke: async (p) => ((prompt = p.prompt), { ok: true, stdout: "" }) });
    assert.ok(prompt.indexOf("## Past work on the same code") > prompt.indexOf("Issue #50"));
  } finally {
    fs.rmSync(r.root, { recursive: true, force: true });
  }
});

test("a control group gets no brief, chosen by issue number so it is stable, and the evals compare against it", () => {
  const picks = Array.from({ length: 400 }, (_, i) => inBriefHoldout("o/demo", i + 1, {}));
  const share = picks.filter(Boolean).length / picks.length;
  assert.ok(share > 0.12 && share < 0.28, `about a fifth by default (${share})`);
  assert.equal(inBriefHoldout("o/demo", 7, {}), inBriefHoldout("o/demo", 7, {}), "the same on every retry");
  assert.equal(picks.some(Boolean) && Array.from({ length: 400 }, (_, i) => inBriefHoldout("o/demo", i + 1, { FACTORY_TASK_BRIEF_HOLDOUT_PCT: "0" })).some(Boolean), false);
  assert.equal(Array.from({ length: 50 }, (_, i) => inBriefHoldout("o/demo", i + 1, { FACTORY_TASK_BRIEF_HOLDOUT_PCT: "100" })).every(Boolean), true);

  const attempts = [
    { outcome: "merged", taskBrief: true, briefReview: { criteria: 4, passed: 4, failed: 0, seriousDefects: 0, criteriaMissed: false } },
    { outcome: "blocked", taskBrief: true, briefReview: { criteria: 4, passed: 2, failed: 2, seriousDefects: 1, criteriaMissed: false } },
    { outcome: "blocked", briefHoldout: true },
    { outcome: "merged", briefHoldout: true },
    { outcome: "blocked" },
  ];
  const insight = taskBriefInsight(attempts);
  assert.equal(insight.controlGroup.n, 2);
  assert.equal(insight.controlGroup.rate, 50);
  assert.equal(insight.withoutBrief.n, 3, "old attempts and the control group together");
  assert.equal(insight.reviewed, 2);
  assert.equal(insight.avgCriteriaPassed, 0.75);
  assert.equal(insight.criteriaMissed.rate, 0);
});

test("the review verdict shows whether the definition of done was enough", () => {
  assert.equal(briefReviewStats({ criteria: [] }), null);
  assert.deepEqual(briefReviewStats({ criteria: [{ status: "PASS" }, { status: "fail" }, { status: "DEFERRED" }], defects: [{ severity: "major" }, { severity: "minor" }] }), { criteria: 3, passed: 2, failed: 1, seriousDefects: 1, criteriaMissed: false });
  assert.equal(briefReviewStats({ criteria: [{ status: "PASS" }], defects: [{ severity: "blocker" }] }).criteriaMissed, true, "every criterion passed and a blocker was still found");
});

test("holdout scenarios run from the state volume; the reviewer learns which failed, never the script", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-holdout-"));
  try {
    const config = { runtime: { stateFile: path.join(dir, "state", "state.json") } };
    assert.deepEqual(await runHoldoutScenarios({ config, repoConfig, worktreePath: "/w", baseRepoPath: "/b" }), { ran: false });
    write(dir, "state/holdout/demo/01-cross-tenant.sh", "curl -fsS localhost:8787/t/other/users && exit 1 || exit 0\n# SECRET-SCENARIO-TEXT\n");
    write(dir, "state/holdout/demo/02-revoked-token.sh", "node check-revoked.mjs\n");
    write(dir, "state/holdout/demo/notes.txt", "not a scenario");
    write(dir, "state/holdout/other-repo/x.sh", "exit 1\n");
    assert.deepEqual(listScenarios(config, repoConfig).map((s) => s.name), ["01-cross-tenant", "02-revoked-token"]);

    const ran = [];
    const result = await runHoldoutScenarios({ config, repoConfig, worktreePath: "/w", baseRepoPath: "/b", sandboxRunner: async (p) => (ran.push(p), p.shellCmd.includes("check-revoked") ? { code: 1, stdout: "a revoked token was accepted\n", stderr: "" } : { code: 0, stdout: "ok", stderr: "" }) });
    assert.equal(ran.length, 2);
    assert.equal(ran[0].worktreePath, "/w");
    assert.deepEqual({ total: result.total, passed: result.passed, satisfaction: result.satisfaction }, { total: 2, passed: 1, satisfaction: 0.5 });
    const section = holdoutSection(result);
    assert.match(section, /1 of 2 passed on this change[\s\S]*### Failed: 02-revoked-token \(exit 1\)[\s\S]*a revoked token was accepted/);
    assert.doesNotMatch(section, /check-revoked\.mjs|SECRET-SCENARIO-TEXT/, "the scenario's own text is not shown");
    assert.match(holdoutSection({ ran: true, total: 2, passed: 2, failed: [] }), /All 2 passed/);
    assert.equal(holdoutSection({ ran: false }), "");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("an ablation is read against the noise between two identical runs", () => {
  const summary = summarizeAblation([
    { variant: "full", successRate: 0.5, baseline: true },
    { variant: "full again", successRate: 0.54, baseline: true, repeat: true },
    { variant: "without lessons", successRate: 0.52 },
    { variant: "without task brief", successRate: 0.3 },
    { variant: "without project rules", successRate: 0.62 },
    { variant: "broken", successRate: null },
  ]);
  assert.equal(summary.baseline, 0.5);
  assert.equal(summary.noise, 0.04);
  assert.deepEqual(summary.rows.map((r) => `${r.variant}: ${r.verdict}`), ["without lessons: within noise", "without task brief: worse without it", "without project rules: better without it", "broken: no result"]);
  assert.equal(summarizeAblation([{ variant: "full", successRate: 0.5, baseline: true }, { variant: "x", successRate: 0.9 }]).rows[0].verdict, "no noise band: cannot say");
});
