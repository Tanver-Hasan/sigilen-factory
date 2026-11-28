import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { reconcileAll } from "../src/reconcile.mjs";
import { StateStore } from "../src/state.mjs";

const LABELS = { queued: "factory:queued", inProgress: "factory:in-progress", readyForReview: "factory:ready-for-review", blocked: "factory:blocked", needsApproval: "needs-owner-approval" };

test("reconciliation fixes contradictory labels and leaves consistent issues alone", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-rec-"));
  const state = new StateStore(path.join(dir, "state.json"));
  const edits = [];
  try {
    state.upsertItem("o/r", 2, { repo: "o/r", stage: "merged" });
    const res = await reconcileAll({
      config: { labels: LABELS },
      repoConfig: { owner: "o", name: "r" },
      state,
      openIssues: [
        { number: 1, labels: ["factory:queued", "factory:in-progress"] },
        { number: 2, labels: ["factory:blocked"] },
        { number: 3, labels: ["factory:queued", "deferred"] },
        { number: 4, labels: ["factory:queued", "needs-owner-approval"] },
        { number: 5, labels: ["factory:queued", "factory:in-progress"] },
        { number: 6, labels: ["factory:queued"] },
      ],
      livePipelines: [{ repo: "o/r", issueNumber: 5 }],
      editLabels: async (_o, _n, num, change) => edits.push([num, change]),
    });
    assert.deepEqual(res.fixed.map((f) => f.issue), [1, 2, 3, 4]);
    assert.deepEqual(edits.find((e) => e[0] === 2)[1], { remove: ["factory:blocked"] });
  } finally {
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
