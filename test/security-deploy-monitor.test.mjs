import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SecurityAuditLog } from "../src/security-gate.mjs";
import { shepherdOpenPrs } from "../src/shepherd.mjs";
import { StateStore } from "../src/state.mjs";
import { installFakeGh } from "./helpers/fake-gh.mjs";

test("the security audit trail rotates instead of growing forever, and summaries reflect new events", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-audit-"));
  try {
    const audit = new SecurityAuditLog(path.join(dir, "state.json"));
    audit.record({ event: "gate_a_sec_blocked", secretCount: 1 });
    assert.equal(audit.getSummary().secretBlocks, 1);
    fs.appendFileSync(path.join(dir, "audit.jsonl"), "x".repeat(5 * 1024 * 1024 + 10) + "\n");
    audit.record({ event: "gate_b_sec_verdict", passed: true });
    assert.ok(fs.existsSync(path.join(dir, "audit.jsonl.1")), "the big file was rotated");
    assert.ok(fs.statSync(path.join(dir, "audit.jsonl")).size < 1024, "a fresh file was started");
    const summary = audit.getSummary();
    assert.equal(summary.secretBlocks, 1, "events in the rotated file still count");
    assert.equal(summary.securityReviewsPassed, 1, "the summary cache refreshes after new events");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a deploy run stuck long after merge stops the wait (deploy_unverified); recent merges keep waiting", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vf-deploy-"));
  const stuckSince = new Date(Date.now() - 4 * 3_600_000).toISOString();
  const fake = installFakeGh({
    prList: [],
    deployRuns: [{ id: 1, name: "Deploy", path: ".github/workflows/deploy.yml", status: "in_progress", conclusion: null, created_at: stuckSince, html_url: "https://x" }],
  });
  const state = new StateStore(path.join(tmp, "state.json"));
  const silent = { info() {}, warn() {}, error() {}, debug() {}, child() { return silent; } };
  try {
    const longAgo = new Date(Date.now() - 5 * 3_600_000).toISOString();
    const recent = new Date(Date.now() - 10 * 60_000).toISOString();
    state.upsertItem("o/r", 7, { repo: "o/r", stage: "merged", prNumber: 70, mergedAt: longAgo });
    state.upsertItem("o/r", 8, { repo: "o/r", stage: "merged", prNumber: 80, mergedAt: recent });
    const outcomes = await shepherdOpenPrs({
      config: {
        labels: { queued: "factory:queued", inProgress: "factory:in-progress", readyForReview: "factory:ready-for-review", blocked: "factory:blocked", needsApproval: "needs-owner-approval" },
        mergePolicy: { mode: "manual" },
        budgets: { maxFixRetries: 3 },
        runtime: { stateFile: path.join(tmp, "state.json") },
      },
      repoConfig: { owner: "o", name: "r", defaultBranch: "main", requiredCiChecks: [] },
      state,
      logger: silent,
    });
    assert.ok(outcomes.some((o) => o.issue === 7 && o.action === "deploy_timeout"), JSON.stringify(outcomes));
    assert.ok(outcomes.some((o) => o.issue === 8 && o.action === "deploy_pending"), "a recent merge keeps waiting");
    assert.equal(state.getItem("o/r", 7).stage, "deploy_unverified");
    assert.ok(fake.calls().some((c) => c[0] === "issue" && c[1] === "comment" && c.join(" ").includes("Deploy Not Verified")));
  } finally {
    state.close();
    fake.restore();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("no deploy is ever claimed without a run: repos without deploy workflows record deploy_skipped", async () => {
  const { evaluateDeployStatus } = await import("../src/shepherd.mjs");
  const mergedAt = new Date(Date.now() - 3_600_000).toISOString();
  assert.equal(evaluateDeployStatus({ mergedAt, deployRuns: [] }).status, "no_workflow");
  const before = [{ name: "Deploy", status: "completed", conclusion: "success", createdAt: new Date(Date.now() - 7_200_000).toISOString() }];
  assert.equal(evaluateDeployStatus({ mergedAt, deployRuns: before }).status, "pending", "deploys exist but none ran for this merge");
});

test("deploy checks only accept known services (no prototype keys)", async () => {
  const { resolveServiceSpec } = await import("../src/deploy-check.mjs");
  assert.throws(() => resolveServiceSpec({ service: "constructor" }), /Unknown Sigilen service/);
  assert.throws(() => resolveServiceSpec({ service: "__proto__" }), /Unknown Sigilen service/);
  assert.throws(() => resolveServiceSpec({ tenant: "Bad_Slug!" }), /Invalid tenant slug/);
});

test("a merge with no deploy run frees its slot after 15 minutes (not 3 hours); a newer merge keeps waiting", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vf-nodeploy-"));
  const before = new Date(Date.now() - 6 * 3_600_000).toISOString();
  const fake = installFakeGh({
    prList: [],
    deployRuns: [{ id: 1, name: "Deploy", path: ".github/workflows/deploy.yml", status: "completed", conclusion: "success", created_at: before, html_url: "https://x" }],
  });
  const state = new StateStore(path.join(tmp, "state.json"));
  const silent = { info() {}, warn() {}, error() {}, debug() {}, child() { return silent; } };
  try {
    state.upsertItem("o/r", 7, { repo: "o/r", stage: "merged", prNumber: 70, mergedAt: new Date(Date.now() - 20 * 60_000).toISOString() });
    state.upsertItem("o/r", 8, { repo: "o/r", stage: "merged", prNumber: 80, mergedAt: new Date(Date.now() - 5 * 60_000).toISOString() });
    await shepherdOpenPrs({
      config: {
        labels: { queued: "factory:queued", inProgress: "factory:in-progress", readyForReview: "factory:ready-for-review", blocked: "factory:blocked", needsApproval: "needs-owner-approval" },
        mergePolicy: { mode: "manual" },
        budgets: { maxFixRetries: 3 },
        runtime: { stateFile: path.join(tmp, "state.json") },
      },
      repoConfig: { owner: "o", name: "r", defaultBranch: "main", requiredCiChecks: [] },
      state,
      logger: silent,
    });
    assert.equal(state.getItem("o/r", 7).stage, "deploy_skipped", "no deploy started 20 minutes after the merge");
    assert.equal(state.getItem("o/r", 8).stage, "merged", "5 minutes after the merge it still waits");
  } finally {
    state.close();
    fake.restore();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
