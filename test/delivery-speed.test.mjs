import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { reviewChecklist } from "../src/gates.mjs";
import { LessonsAndEvalsStore } from "../src/lessons.mjs";
import { lintPlan } from "../src/plan-lint.mjs";
import { shepherdOpenPrs } from "../src/shepherd.mjs";
import { StateStore } from "../src/state.mjs";
import { installFakeGh } from "./helpers/fake-gh.mjs";

const silent = { info() {}, warn() {}, error() {}, debug() {}, child() { return silent; } };

test("a PR whose only problem is merge conflicts is rebuilt on the latest main after two failed attempts", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vf-rebuild-"));
  // A real conflict: main and the PR branch change the same line of src/a.ts.
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, stdio: "pipe" }).toString();
  git(tmp, "init", "-q", "--bare", "-b", "main", "origin.git");
  const seed = path.join(tmp, "seed");
  git(tmp, "clone", "-q", path.join(tmp, "origin.git"), seed);
  fs.mkdirSync(path.join(seed, "src"));
  fs.writeFileSync(path.join(seed, "src/a.ts"), "export const a = 1;\n");
  git(seed, "add", "-A"); git(seed, "commit", "-q", "-m", "base"); git(seed, "push", "-q", "origin", "HEAD:main");
  git(seed, "checkout", "-q", "-b", "factory/issue-201-thing");
  fs.writeFileSync(path.join(seed, "src/a.ts"), "export const a = 2;\n");
  git(seed, "commit", "-q", "-am", "pr change"); git(seed, "push", "-q", "origin", "factory/issue-201-thing");
  git(seed, "checkout", "-q", "main");
  fs.writeFileSync(path.join(seed, "src/a.ts"), "export const a = 3;\n");
  git(seed, "commit", "-q", "-am", "main change"); git(seed, "push", "-q", "origin", "main");
  git(tmp, "clone", "-q", path.join(tmp, "origin.git"), path.join(tmp, "r"));
  const fake = installFakeGh({
    prList: [{ number: 21, title: "Add thing (#201)", headRefName: "factory/issue-201-thing", url: "", labels: [] }],
    prs: {
      21: {
        number: 21, url: "https://github.com/o/r/pull/21", state: "OPEN", mergeable: "CONFLICTING", mergeStateStatus: "DIRTY",
        headRefName: "factory/issue-201-thing", headRefOid: "2222222222222222222222222222222222222221", mergedAt: null, additions: 3, deletions: 1, changedFiles: 1,
        files: { nodes: [{ path: "src/a.ts" }] },
        commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS", contexts: { nodes: [] } } } }] },
        reviewThreads: { nodes: [] }, reviews: { nodes: [] }, comments: { nodes: [] },
      },
    },
  });
  const state = new StateStore(path.join(tmp, "state.json"));
  try {
    state.upsertItem("o/r", 201, {
      repo: "o/r", stage: "pr_open", prNumber: 21, conflictAttempts: 2, title: "Add thing",
      verifierPassed: true, branch: "factory/issue-201-thing", changedFiles: ["src/a.ts"], labels: [], devinReview: { headOid: "2222222222222222222222222222222222222221", cleared: true },
    });
    const outcomes = await shepherdOpenPrs({
      config: {
        labels: { queued: "factory:queued", inProgress: "factory:in-progress", readyForReview: "factory:ready-for-review", blocked: "factory:blocked", needsApproval: "needs-owner-approval" },
        mergePolicy: { mode: "manual" },
        budgets: { maxFixRetries: 3 },
        runtime: { stateFile: path.join(tmp, "state.json"), reposDir: tmp, worktreesDir: path.join(tmp, "wt") },
      },
      repoConfig: { owner: "o", name: "r", defaultBranch: "main", requiredCiChecks: [] },
      state,
      logger: silent,
    });
    assert.ok(outcomes.some((o) => o.pr === 21 && o.action === "rebuilt_on_main"), JSON.stringify(outcomes));
    const calls = fake.calls();
    assert.ok(calls.some((c) => c[0] === "pr" && c[1] === "close" && c[2] === "21" && c.includes("--delete-branch")), "old PR closed, branch deleted");
    assert.ok(calls.some((c) => c[0] === "api" && c.includes("ref=refs/heads/factory-archive/issue-201-pr-21") && c.includes("sha=2222222222222222222222222222222222222221")), "its work is kept on a branch of its own first");
    assert.deepEqual(state.getItem("o/r", 201).previousWork, { branch: "factory-archive/issue-201-pr-21", sha: "2222222222222222222222222222222222222221", pr: 21 });
    assert.ok(calls.some((c) => c[0] === "issue" && c[1] === "edit" && c.includes("factory:queued")), "issue queued again");
    assert.equal(state.getItem("o/r", 201).stage, "queued");
    assert.equal(state.getItem("o/r", 201).rebuiltFromPr, 21);
  } finally {
    state.close();
    fake.restore();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("a PR that conflicts and also fails CI is rebuilt on main once patching the conflict has failed twice, retried or not", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vf-rebuild2-"));
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, stdio: "pipe" }).toString();
  git(tmp, "init", "-q", "--bare", "-b", "main", "origin.git");
  const seed = path.join(tmp, "seed");
  git(tmp, "clone", "-q", path.join(tmp, "origin.git"), seed);
  fs.mkdirSync(path.join(seed, "src"));
  fs.writeFileSync(path.join(seed, "src/a.ts"), "export const a = 1;\n");
  git(seed, "add", "-A"); git(seed, "commit", "-q", "-m", "base"); git(seed, "push", "-q", "origin", "HEAD:main");
  git(seed, "checkout", "-q", "-b", "factory/issue-301-x");
  fs.writeFileSync(path.join(seed, "src/a.ts"), "export const a = 2;\n");
  git(seed, "commit", "-q", "-am", "pr"); git(seed, "push", "-q", "origin", "factory/issue-301-x");
  git(seed, "checkout", "-q", "main");
  fs.writeFileSync(path.join(seed, "src/a.ts"), "export const a = 3;\n");
  git(seed, "commit", "-q", "-am", "main"); git(seed, "push", "-q", "origin", "main");
  git(tmp, "clone", "-q", path.join(tmp, "origin.git"), path.join(tmp, "r"));
  const fake = installFakeGh({
    prList: [{ number: 31, title: "X (#301)", headRefName: "factory/issue-301-x", url: "", labels: [] }],
    prs: {
      31: {
        number: 31, url: "u", state: "OPEN", mergeable: "CONFLICTING", mergeStateStatus: "DIRTY", headRefName: "factory/issue-301-x", headRefOid: "sha31",
        mergedAt: null, additions: 1, deletions: 1, changedFiles: 1, files: { nodes: [{ path: "src/a.ts" }] },
        commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE", contexts: { nodes: [{ __typename: "CheckRun", name: "Verify / Checks", conclusion: "FAILURE", status: "COMPLETED" }] } } } }] },
        reviewThreads: { nodes: [] }, reviews: { nodes: [] }, comments: { nodes: [] },
      },
    },
  });
  const state = new StateStore(path.join(tmp, "state.json"));
  try {
    state.upsertItem("o/r", 301, { repo: "o/r", stage: "pr_open", prNumber: 31, retriedByOwner: true, conflictAttempts: 2, shepherdRetries: 0, verifierPassed: true, branch: "factory/issue-301-x", changedFiles: ["src/a.ts"], labels: [], devinReview: { headOid: "sha31", cleared: true } });
    const outcomes = await shepherdOpenPrs({
      config: { labels: { queued: "factory:queued", inProgress: "factory:in-progress", readyForReview: "factory:ready-for-review", blocked: "factory:blocked", needsApproval: "needs-owner-approval" }, mergePolicy: { mode: "manual" }, budgets: { maxFixRetries: 3 }, runtime: { stateFile: path.join(tmp, "state.json"), reposDir: tmp, worktreesDir: path.join(tmp, "wt") } },
      repoConfig: { owner: "o", name: "r", defaultBranch: "main", requiredCiChecks: ["Verify / Checks"] },
      state,
      logger: silent,
    });
    assert.ok(outcomes.some((o) => o.pr === 31 && o.action === "rebuilt_on_main"), JSON.stringify(outcomes));
  } finally {
    state.close();
    fake.restore();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("review findings from recent PRs become Gate B's checklist", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vf-checklist-"));
  try {
    const store = new LessonsAndEvalsStore(path.join(tmp, "lessons.json"));
    store.addLesson("o/r", { source: "pr_review", rule: "### Unfenced writer duplicates claimed identifiers <!-- DESCRIPTION START -->" });
    store.addLesson("o/r", { source: "ci_failure", rule: "CI failed on PR #9" });
    const checklist = reviewChecklist({ runtime: { stateFile: path.join(tmp, "state.json") } }, { owner: "o", name: "r" });
    assert.match(checklist, /^- Unfenced writer duplicates claimed identifiers$/m);
    assert.ok(!checklist.includes("CI failed"), "only reviewer findings");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("plan checks reject oversized subtasks", () => {
  const files = Array.from({ length: 22 }, (_, i) => `- \`src/f${i}.ts\` (new)`).join("\n");
  const { errors } = lintPlan({
    epic: { title: "E" },
    subtasks: [{ id: "S1", title: "[P2] big", labels: ["priority:P2"], body: `## Acceptance criteria\n- [ ] a\n- [ ] b\n## Relevant files\n${files}` }],
  });
  assert.ok(errors.some((e) => /split it into smaller subtasks/.test(e.message)));
});

test("a factory PR whose issue was closed is closed too, and stops counting as open work", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vf-closed-"));
  const fake = installFakeGh({
    prList: [{ number: 41, title: "Leaked creds (#1154)", headRefName: "factory/issue-1154-leaked-credentials", url: "", labels: [] }],
    prs: {},
    issueStates: { 1154: "CLOSED" },
  });
  const state = new StateStore(path.join(tmp, "state.json"));
  try {
    state.upsertItem("o/r", 1154, { repo: "o/r", stage: "blocked", prNumber: 41 });
    const outcomes = await shepherdOpenPrs({
      config: { labels: { queued: "factory:queued", inProgress: "factory:in-progress", readyForReview: "factory:ready-for-review", blocked: "factory:blocked", needsApproval: "needs-owner-approval" }, mergePolicy: { mode: "manual" }, budgets: { maxFixRetries: 3 }, runtime: { stateFile: path.join(tmp, "state.json"), reposDir: tmp, worktreesDir: path.join(tmp, "wt") } },
      repoConfig: { owner: "o", name: "r", defaultBranch: "main", requiredCiChecks: [] },
      state,
      logger: silent,
    });
    assert.ok(outcomes.some((o) => o.pr === 41 && o.action === "pr_closed"), JSON.stringify(outcomes));
    assert.ok(fake.calls().some((c) => c[0] === "pr" && c[1] === "close" && c[2] === "41" && !c.includes("--delete-branch")), "PR closed, branch kept");
    assert.equal(state.getItem("o/r", 1154).stage, "completed");
  } finally {
    state.close();
    fake.restore();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("reconcile: a tracked issue closed on GitHub is finished in the factory too", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vf-recon-"));
  const fake = installFakeGh({ prList: [], prs: {}, issueStates: { 501: "CLOSED", 502: "OPEN" } });
  const state = new StateStore(path.join(tmp, "state.json"));
  try {
    state.upsertItem("o/r", 501, { repo: "o/r", stage: "waiting_dependency" });
    state.upsertItem("o/r", 502, { repo: "o/r", stage: "blocked" });
    const outcomes = await shepherdOpenPrs({
      config: { labels: { queued: "factory:queued", inProgress: "factory:in-progress", readyForReview: "factory:ready-for-review", blocked: "factory:blocked", needsApproval: "needs-owner-approval" }, mergePolicy: { mode: "manual" }, budgets: { maxFixRetries: 3 }, runtime: { stateFile: path.join(tmp, "state.json"), reposDir: tmp, worktreesDir: path.join(tmp, "wt") } },
      repoConfig: { owner: "o", name: "r", defaultBranch: "main", requiredCiChecks: [] },
      state,
      logger: silent,
    });
    assert.ok(outcomes.some((o) => o.issue === 501 && o.action === "issue_closed_reconciled"));
    assert.equal(state.getItem("o/r", 501).stage, "completed");
    assert.equal(state.getItem("o/r", 502).stage, "blocked", "open issues are untouched");
  } finally {
    state.close();
    fake.restore();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("serious design findings on a design document go to the owner, not to fixer retries", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vf-design-"));
  const fake = installFakeGh({
    prList: [{ number: 61, title: "Design (#1148)", headRefName: "factory/issue-1148-design", url: "", labels: [] }],
    prs: {
      61: {
        number: 61, url: "u", state: "OPEN", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", headRefName: "factory/issue-1148-design", headRefOid: "sha61",
        mergedAt: null, additions: 288, deletions: 34, changedFiles: 1, files: { nodes: [{ path: "architecture/user-database-sharding.md" }] },
        commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS", contexts: { nodes: [] } } } }] },
        reviewThreads: { nodes: [{ id: "t1", isResolved: false, isOutdated: false, path: "architecture/user-database-sharding.md", line: 143, comments: { nodes: [{ author: { login: "cursor" }, body: "### Unfenced writer duplicates claimed identifiers\n\n**High Severity**\n\nRecovery deletes the reservation while the writer can still finish." }] } }] },
        reviews: { nodes: [] }, comments: { nodes: [] },
      },
    },
  });
  const state = new StateStore(path.join(tmp, "state.json"));
  try {
    state.upsertItem("o/r", 1148, { repo: "o/r", stage: "pr_open", prNumber: 61, verifierPassed: true, branch: "factory/issue-1148-design", labels: [], devinReview: { headOid: "sha61", cleared: true } });
    const outcomes = await shepherdOpenPrs({
      config: { labels: { queued: "factory:queued", inProgress: "factory:in-progress", readyForReview: "factory:ready-for-review", blocked: "factory:blocked", needsApproval: "needs-owner-approval" }, mergePolicy: { mode: "manual" }, budgets: { maxFixRetries: 3 }, runtime: { stateFile: path.join(tmp, "state.json"), reposDir: tmp, worktreesDir: path.join(tmp, "wt") } },
      repoConfig: { owner: "o", name: "r", defaultBranch: "main", requiredCiChecks: [] },
      state,
      logger: silent,
    });
    assert.ok(outcomes.some((o) => o.pr === 61 && o.action === "needs_owner_decision"), JSON.stringify(outcomes));
    const calls = fake.calls();
    assert.ok(calls.some((c) => c[0] === "issue" && c[1] === "edit" && c.includes("needs-owner-approval")));
    assert.ok(calls.some((c) => c[0] === "issue" && c[1] === "comment" && c.join(" ").includes("Design decision needed")));
    assert.equal(state.getItem("o/r", 1148).stage, "needs_owner_approval");
  } finally {
    state.close();
    fake.restore();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
