import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { openPrWorkItems, resolveWipLimit, runFactoryPass } from "../src/orchestrator.mjs";
import { StateStore } from "../src/state.mjs";
import { installFakeGh } from "./helpers/fake-gh.mjs";

function withEnv(vars, fn) {
  const prev = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test("the work-in-progress limit defaults to the concurrency and can be set explicitly", () => {
  withEnv({ FACTORY_MAX_OPEN_PRS: undefined, FACTORY_WAIT_FOR_PR_DEPLOY: undefined }, () => assert.equal(resolveWipLimit(2), 2));
  withEnv({ FACTORY_MAX_OPEN_PRS: undefined, FACTORY_WAIT_FOR_PR_DEPLOY: "true" }, () => assert.equal(resolveWipLimit(3), 1));
  withEnv({ FACTORY_MAX_OPEN_PRS: "4" }, () => assert.equal(resolveWipLimit(2), 4));
  withEnv({ FACTORY_MAX_OPEN_PRS: "0" }, () => assert.equal(resolveWipLimit(2), 0, "0 = no limit"));
});

test("no new issue is picked up while open or undeployed PRs fill the work-in-progress limit", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-wip-"));
  const fake = installFakeGh({ prList: [], deployRuns: [] });
  const state = new StateStore(path.join(dir, "state.json"));
  const silent = { info() {}, warn() {}, error() {}, debug() {}, child() { return silent; } };
  try {
    for (const [n, stage] of [[1, "pr_open"], [2, "ready_for_review"], [3, "merged"], [4, "deployed"], [5, "pr_closed"], [6, "blocked"]]) {
      state.upsertItem("o/r", n, { repo: "o/r", stage, prNumber: 100 + n, mergedAt: stage === "merged" ? new Date().toISOString() : undefined });
    }
    state.upsertItem("o/r", 7, { repo: "o/r", stage: "blocked" });
    assert.deepEqual(
      openPrWorkItems(state, "o/r").map((it) => it.issueNumber).sort(),
      [1, 2, 3, 6],
      "blocked issues with an open PR count; deployed, closed, and PR-less blocked issues don't"
    );
    const res = await withEnv({ FACTORY_MAX_OPEN_PRS: undefined, FACTORY_WAIT_FOR_PR_DEPLOY: undefined, FACTORY_DEPLOY_WAIT_TIMEOUT_MIN: "100000" }, () =>
      runFactoryPass({
        config: {
          labels: { queued: "factory:queued", inProgress: "factory:in-progress", readyForReview: "factory:ready-for-review", blocked: "factory:blocked", needsApproval: "needs-owner-approval" },
          mergePolicy: { mode: "manual" },
          budgets: { maxFixRetries: 1, maxSubtasksPerRun: 5 },
          runtime: { stateFile: path.join(dir, "state.json"), concurrency: 2, implementerDriver: "claude", implementerFailover: "", models: {} },
        },
        repoConfig: { owner: "o", name: "r", defaultBranch: "main", requiredCiChecks: [] },
        epicNumber: null,
        state,
        logger: silent,
      })
    );
    assert.deepEqual(res.results, [], "nothing new was claimed");
    assert.equal(res.wipLimit, 2);
    assert.ok(res.waitingOnOpenPrs.length >= 2, `waiting on open PRs: ${JSON.stringify(res.waitingOnOpenPrs)}`);
  } finally {
    state.close();
    fake.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
