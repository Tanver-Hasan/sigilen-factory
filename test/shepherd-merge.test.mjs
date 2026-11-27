import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { shepherdOpenPrs } from "../src/shepherd.mjs";
import { StateStore } from "../src/state.mjs";
import { installFakeGh } from "./helpers/fake-gh.mjs";

const minutesAgo = (m) => new Date(Date.now() - m * 60_000).toISOString();

const openPr = ({ number, branch, sha, files, additions = 3, deletions = 1 }) => ({
  number,
  url: `https://github.com/o/r/pull/${number}`,
  state: "OPEN",
  mergeable: "MERGEABLE",
  mergeStateStatus: "CLEAN",
  headRefName: branch,
  headRefOid: sha,
  mergedAt: null,
  additions,
  deletions,
  changedFiles: files.length,
  files: { nodes: files.map((p) => ({ path: p })) },
  commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS", contexts: { nodes: [] } } } }] },
  reviewThreads: { nodes: [] },
  reviews: { nodes: [] },
  comments: { nodes: [] },
});

test("shepherd merge decisions use live PR data and PR-bound verification", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vf-shep-"));
  const humanMergedAt = minutesAgo(10);
  const fake = installFakeGh({
    prList: [
      { number: 11, title: "Docs tweak (#101)", headRefName: "factory/issue-101-docs", url: "", labels: [] },
      { number: 12, title: "Docs + vault (#102)", headRefName: "factory/issue-102-docs", url: "", labels: [] },
      { number: 13, title: "Update copy for #103", headRefName: "feature/copy-update", url: "", labels: [] },
    ],
    prs: {
      11: openPr({ number: 11, branch: "factory/issue-101-docs", sha: "sha11", files: ["docs/a.md"] }),
      12: openPr({ number: 12, branch: "factory/issue-102-docs", sha: "sha12", files: ["docs/b.md", "packages/vault/keys.ts"] }),
      13: openPr({ number: 13, branch: "feature/copy-update", sha: "sha13", files: ["docs/c.md"] }),
      14: { ...openPr({ number: 14, branch: "factory/issue-104-x", sha: "sha14", files: ["docs/d.md"] }), state: "MERGED", mergedAt: humanMergedAt },
    },
    checkRuns: {
      sha11: [{ name: "Checks", status: "completed", conclusion: "success" }],
      sha12: [{ name: "Checks", status: "completed", conclusion: "success" }],
      sha13: [
        { name: "Checks", status: "completed", conclusion: "success" },
        { name: "Devin Review", status: "completed", conclusion: "success" },
      ],
    },
    deployRuns: [
      { id: 77, name: "Deploy Workers", path: ".github/workflows/deploy.yml", status: "completed", conclusion: "failure", html_url: "https://example.test/runs/77", created_at: minutesAgo(9) },
    ],
    runLog: "Error: wrangler deploy failed: bundle exceeds size limit",
  });

  const state = new StateStore(path.join(tmp, "state.json"));
  const base = { repo: "o/r", stage: "pr_open", labels: ["documentation"], linesChanged: 4, verifierPassed: true };
  state.upsertItem("o/r", 101, { ...base, prNumber: 11, branch: "factory/issue-101-docs", changedFiles: ["docs/a.md"], devinReview: { headOid: "sha11", cleared: true } });
  state.upsertItem("o/r", 102, { ...base, prNumber: 12, branch: "factory/issue-102-docs", changedFiles: ["docs/b.md"], devinReview: { headOid: "sha12", cleared: true } });
  state.upsertItem("o/r", 103, { ...base, stage: "deployed", prNumber: 30, branch: "factory/issue-103-old", changedFiles: ["docs/c.md"] });
  state.upsertItem("o/r", 104, { ...base, prNumber: 14, branch: "factory/issue-104-x", changedFiles: ["docs/d.md"] });

  const silent = { info() {}, warn() {}, error() {}, debug() {}, child() { return silent; } };
  try {
    const outcomes = await shepherdOpenPrs({
      config: {
        labels: { queued: "factory:queued", inProgress: "factory:in-progress", readyForReview: "factory:ready-for-review", blocked: "factory:blocked", needsApproval: "needs-owner-approval" },
        mergePolicy: { mode: "auto-low-risk", mergeMethod: "squash", deleteBranch: true, lowRiskLabels: ["documentation"], lowRiskPriorities: ["priority:P3"], requireHumanLabels: ["security"], maxAutoMergeFiles: 12, maxAutoMergeLines: 400 },
        budgets: { maxFixRetries: 3 },
        runtime: { stateFile: path.join(tmp, "state.json") },
      },
      repoConfig: { owner: "o", name: "r", defaultBranch: "main", highRiskPathPrefixes: ["packages/vault/", ".github/"], requiredCiChecks: [] },
      state,
      logger: silent,
    });
    const actionFor = (pr) => outcomes.filter((o) => o.pr === pr).map((o) => o.action);
    const merged = fake.calls().filter((a) => a[0] === "pr" && a[1] === "merge").map((a) => a[2]);

    assert.ok(actionFor(11).includes("auto_merged"), "low-risk factory PR still auto-merges");
    assert.deepEqual(actionFor(12), ["ready_for_review"], "a later high-risk file on the PR forces human review");
    assert.deepEqual(actionFor(13), ["waiting"], "a non-factory PR never inherits another PR's verification");
    assert.deepEqual(merged, ["11"]);
    assert.ok(actionFor(14).includes("deploy_fix_issue_created"), "human-merged PR is judged by GitHub's mergedAt");
    assert.equal(state.getItem("o/r", 104).mergedAt, humanMergedAt);
  } finally {
    fake.restore();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
