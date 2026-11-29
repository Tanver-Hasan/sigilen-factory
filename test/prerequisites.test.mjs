import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { deferForPrerequisites, healBlockedIssues, withDependencies } from "../src/orchestrator.mjs";
import { parseDependencies, planBacklog } from "../src/scheduler.mjs";
import { StateStore } from "../src/state.mjs";
import { installFakeGh } from "./helpers/fake-gh.mjs";

const LABELS = { queued: "factory:queued", inProgress: "factory:in-progress", readyForReview: "factory:ready-for-review", blocked: "factory:blocked", needsApproval: "needs-owner-approval" };
const CONFIG = (dir) => ({ labels: LABELS, runtime: { stateFile: path.join(dir, "state.json") } });
const REPO = { owner: "o", name: "r", defaultBranch: "main" };

test("a prerequisite is scheduled before other work, at the priority of the issue waiting on it", () => {
  const issue = (number, labels, body = "") => ({ number, title: `#${number}`, state: "OPEN", labels: ["factory:queued", ...labels], body });
  const { eligible, skipped } = planBacklog({
    issues: [issue(10, ["priority:P1"], "Depends on #20"), issue(20, ["priority:P3"]), issue(30, ["priority:P2"])],
    issueStates: new Map([[20, "OPEN"]]),
    labelsConfig: LABELS,
  });
  assert.deepEqual(skipped.map((s) => [s.issue.number, s.reason]), [[10, "waiting_on_dependencies"]]);
  assert.deepEqual(eligible.map((e) => e.issue.number), [20, 30], "the P3 prerequisite of a P1 issue goes before an unrelated P2");
  assert.equal(eligible[0].unblocks, 1);
});

test("an issue missing a prerequisite waits in the queue with the dependency declared, instead of being blocked", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-prereq-"));
  const fake = installFakeGh({ issues: { 5: { number: 5, title: "Org connections", body: "Owner's spec.", state: "OPEN", url: "u" } } });
  const state = new StateStore(path.join(dir, "state.json"));
  try {
    state.upsertItem("o/r", 5, { repo: "o/r", stage: "implementing" });
    const waitingOn = await deferForPrerequisites({
      config: CONFIG(dir),
      repoConfig: REPO,
      issue: { number: 5, title: "Org connections", labels: ["priority:P2", "factory:in-progress"] },
      state,
      reason: "Organizations are not on main yet.",
      existing: [3],
      missing: [{ title: "Add ORGANIZATIONS_ENABLED flag", body: "Flag + config" }],
    });
    assert.deepEqual(waitingOn, [3, 999], "the existing prerequisite plus the newly opened one");
    const calls = fake.calls();
    const created = calls.find((c) => c[0] === "issue" && c[1] === "create");
    assert.ok(created.includes("factory:queued") && created.includes("priority:P2") && created.join(" ").includes("Needed by #5"));
    const body = calls.find((c) => c[0] === "__body__" && c[1] === "5")[2];
    assert.match(body, /^Owner's spec\./);
    assert.deepEqual(parseDependencies(body, 5).sort((a, b) => a - b), [3, 999], "the scheduler sees the dependencies");
    assert.ok(calls.some((c) => c[0] === "issue" && c[1] === "edit" && c.includes("factory:queued") && c.includes("factory:in-progress")));
    assert.ok(calls.some((c) => c[0] === "issue" && c[1] === "comment" && c.join(" ").includes("Waiting for prerequisites")));
    assert.equal(state.getItem("o/r", 5).stage, "waiting_dependency");
    assert.deepEqual(withDependencies(withDependencies("x", [3]), [4]).match(/Depends on #\d+/g), ["Depends on #3", "Depends on #4"], "blocks merge, not repeat");
  } finally {
    state.close();
    fake.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("blocked issues heal themselves: dependency blocks start waiting, placeholder blocks go back in the queue", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-heal-"));
  const fake = installFakeGh({ issues: { 8: { number: 8, title: "Org connections", body: "Spec", state: "OPEN", url: "u" } } });
  const state = new StateStore(path.join(dir, "state.json"));
  try {
    state.upsertItem("o/r", 7, { repo: "o/r", stage: "blocked", reason: "One concise paragraph describing what was implemented, why it is already completed on main, or why approval/intervention is needed." });
    state.upsertItem("o/r", 8, { repo: "o/r", stage: "blocked", title: "Org connections", reason: "Organization connections cannot be implemented on origin/main at cf9a7ca5. #1090 (organizations, ORGANIZATIONS_ENABLED) must land first." });
    state.upsertItem("o/r", 9, { repo: "o/r", stage: "blocked", reason: "Tests for #12 keep timing out on the runner." });
    const issueStates = async () => new Map([[1090, "OPEN"], [12, "OPEN"]]);
    const healed = await healBlockedIssues({ config: CONFIG(dir), repoConfig: REPO, state, issueStates });
    assert.deepEqual(healed.map((h) => [h.issue, h.action]), [[7, "requeued"], [8, "waiting_dependency"]]);
    const requeued = state.getItem("o/r", 7);
    assert.deepEqual([requeued.stage, requeued.healVersion, requeued.reason ?? null], ["queued", 2, null], "placeholder block cleared; the issue is queued again, and the heal mark is kept so it is healed once");
    assert.deepEqual(state.getItem("o/r", 8).waitingOn, [1090]);
    assert.equal(state.getItem("o/r", 9).stage, "blocked", "a real failure that merely mentions an issue stays blocked");
    assert.deepEqual(await healBlockedIssues({ config: CONFIG(dir), repoConfig: REPO, state, issueStates }), [], "each item is inspected once");
  } finally {
    state.close();
    fake.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a prerequisite counts as done only once it is deployed, so dependents are built and deployed after it", async () => {
  const { applyPendingDeploys } = await import("../src/orchestrator.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-deploydep-"));
  const state = new StateStore(path.join(dir, "state.json"));
  try {
    state.upsertItem("o/r", 1090, { repo: "o/r", stage: "monitoring_deploy" });
    state.upsertItem("o/r", 1091, { repo: "o/r", stage: "deployed" });
    const states = applyPendingDeploys(new Map([[1090, "CLOSED"], [1091, "CLOSED"], [1092, "CLOSED"]]), state, "o/r");
    assert.deepEqual([...states], [[1090, "OPEN"], [1091, "CLOSED"], [1092, "CLOSED"]], "merged but still deploying = not done yet");
  } finally {
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
