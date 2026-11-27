import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { mergeAnyway } from "../src/merge-override.mjs";
import { StateStore } from "../src/state.mjs";

const LABELS = { queued: "factory:queued", inProgress: "factory:in-progress", readyForReview: "factory:ready-for-review", blocked: "factory:blocked", needsApproval: "needs-owner-approval" };

test("merge anyway: threads answered and resolved, findings kept in a follow-up, PR merged, deploy tracking continues", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-merge-"));
  const state = new StateStore(path.join(dir, "state.json"));
  const calls = [];
  const gh = {
    fetchPrDetails: async () => ({ state: "OPEN", reviewThreads: { nodes: [
      { id: "T1", isResolved: false, path: "architecture/user-database-sharding.md", line: 143, comments: { nodes: [{ body: "### Unfenced writer duplicates claimed identifiers **High Severity**" }] } },
      { id: "T2", isResolved: true, comments: { nodes: [{ body: "old" }] } },
    ] } }),
    createIssue: async (_o, _n, spec) => (calls.push(["create", spec.title, spec.labels]), { number: 1400 }),
    replyToReviewThread: async (id, body) => calls.push(["reply", id, body]),
    resolveReviewThread: async (id) => calls.push(["resolve", id]),
    mergePullRequest: async (_o, _n, pr) => calls.push(["merge", pr]),
    editIssueLabels: async (_o, _n, num, change) => calls.push(["labels", num, change]),
    commentOnIssue: async (_o, _n, num, body) => calls.push(["comment", num, body]),
  };
  try {
    state.upsertItem("o/r", 1148, { repo: "o/r", stage: "blocked", prNumber: 1261 });
    const res = await mergeAnyway({ config: { labels: LABELS, mergePolicy: { mergeMethod: "squash" }, runtime: { stateFile: path.join(dir, "state.json") } }, repoConfig: { owner: "o", name: "r" }, state, issueNumber: 1148, reason: "Accepted as open questions", gh });
    assert.deepEqual(res, { merged: true, prNumber: 1261, resolvedThreads: 1, followUp: 1400 });
    assert.ok(calls.some((c) => c[0] === "create" && c[2].includes("needs-owner-approval")), "the follow-up waits for the owner");
    assert.ok(calls.some((c) => c[0] === "reply" && c[1] === "T1" && /Accepted as open questions.*#1400/.test(c[2])));
    assert.ok(calls.some((c) => c[0] === "resolve" && c[1] === "T1") && !calls.some((c) => c[1] === "T2"), "only open threads are touched");
    assert.ok(calls.findIndex((c) => c[0] === "merge") > calls.findIndex((c) => c[0] === "resolve"), "threads resolved before merging");
    assert.equal(state.getItem("o/r", 1148).stage, "merged", "deploy tracking takes over");
    gh.mergePullRequest = async () => {
      throw new Error("Required status checks have not passed");
    };
    state.upsertItem("o/r", 1149, { repo: "o/r", stage: "blocked", prNumber: 1262 });
    await assert.rejects(mergeAnyway({ config: { labels: LABELS, runtime: {} }, repoConfig: { owner: "o", name: "r" }, state, issueNumber: 1149, gh }), /Required status checks/, "branch protection is not bypassed");
    assert.equal(state.getItem("o/r", 1149).stage, "blocked");
  } finally {
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
