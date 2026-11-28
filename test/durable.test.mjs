import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { recordDecisionEvent, recordReminder, waitingForOwner } from "../src/durable-steps.mjs";
import { StateStore } from "../src/state.mjs";

test("durable decision runs: one per issue waiting for the owner, and their steps write to the timeline", async () => {
  const items = [
    { repo: "o/r", issueNumber: 1, stage: "needs_owner_approval" },
    { repo: "o/r", issueNumber: 2, stage: "blocked" },
    { repo: "o/r", issueNumber: 3, stage: "blocked", deferred: true },
    { repo: "o/r", issueNumber: 4, stage: "pr_open" },
    { repo: "x/y", issueNumber: 5, stage: "blocked" },
  ];
  assert.deepEqual(waitingForOwner(items, "o/r").map((i) => i.issueNumber), [1, 2]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-durable-"));
  const prev = process.env.FACTORY_STATE_FILE;
  process.env.FACTORY_STATE_FILE = path.join(dir, "state.json");
  try {
    await recordReminder({ repo: "o/r", issue: 1, title: "t" }, "1d");
    await recordDecisionEvent({ repo: "o/r", issue: 1, title: "t" }, { action: "approve" });
    const s = new StateStore(path.join(dir, "state.json"));
    assert.deepEqual(s.listEvents("o/r", 1).map((e) => [e.type, e.data.after || e.data.action]), [["reminder", "1d"], ["decision", "approve"]]);
    s.close();
  } finally {
    if (prev === undefined) delete process.env.FACTORY_STATE_FILE;
    else process.env.FACTORY_STATE_FILE = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the decision workflow uses the SDK's directives, a hook per issue and durable sleeps", () => {
  const src = fs.readFileSync(new URL("../workflows/owner-decision.ts", import.meta.url), "utf8");
  assert.match(src, /"use workflow"/);
  assert.equal((src.match(/"use step"/g) || []).length, 2);
  assert.match(src, /createHook<DecisionPayload>\(\{ token: decisionToken/);
  assert.match(src, /sleep\(wait\)/);
});

test("durable after-merge runs: picked up once per merged issue, and every way PR Pilot settles a deploy ends them", async () => {
  const { mergedAwaitingFollowUp, afterDeployDue } = await import("../src/durable-steps.mjs");
  const items = [
    { repo: "o/r", issueNumber: 1, stage: "merged", prNumber: 11 },
    { repo: "o/r", issueNumber: 2, stage: "monitoring_deploy", prNumber: 12 },
    { repo: "o/r", issueNumber: 3, stage: "merged", prNumber: 13, durableAfterMerge: true },
    { repo: "o/r", issueNumber: 4, stage: "deployed", prNumber: 14 },
  ];
  assert.deepEqual(mergedAwaitingFollowUp(items, "o/r").map((i) => i.issueNumber), [1, 2]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-am-"));
  const store = new StateStore(path.join(dir, "state.json"));
  globalThis.__vfSharedState = store;
  try {
    store.upsertItem("o/r", 5, { stage: "deployed", postDeployCheck: { status: "pending", dueAt: "2026-11-28T03:00:00Z" } });
    store.upsertItem("o/r", 6, { stage: "deployed" });
    assert.equal(await afterDeployDue({ repo: "o/r", issue: 5 }), "2026-11-28T03:00:00Z");
    assert.equal(await afterDeployDue({ repo: "o/r", issue: 6 }), null);
  } finally {
    delete globalThis.__vfSharedState;
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const src = fs.readFileSync(new URL("../workflows/after-merge.ts", import.meta.url), "utf8");
  for (const stage of ["deployed", "deploy_failed", "deploy_skipped", "deploy_unverified"]) assert.match(src, new RegExp(`"${stage}"`));
  assert.match(src, /sleep\("2m"\)/);
  assert.match(src, /sleep\(new Date\(dueAt\)\)/);
});

test("#1161: a security-gate block lists its findings instead of 'no criteria table'", async () => {
  const { formatVerifierMarkdown } = await import("../src/gates.mjs");
  const md = formatVerifierMarkdown(
    { verdict: "FAIL", summary: "Blocked by deterministic Security Gate (2 finding(s)).", criteria: [], defects: [
      { severity: "blocker", file: "packages/vault/test/fixtures.ts", line: 1, issue: "Possible secret: AWS access key" },
      { severity: "blocker", file: "package.json", line: 1, issue: "New lifecycle script: postinstall" },
    ] },
    "security-gate",
    "deterministic-0-token"
  );
  assert.doesNotMatch(md, /No structured criteria table returned/);
  assert.match(md, /\*\*Findings \(2\):\*\*/);
  assert.match(md, /`packages\/vault\/test\/fixtures\.ts`: Possible secret: AWS access key/);
  assert.match(md, /`package\.json`: New lifecycle script: postinstall/);
});

test("claimed issues run as durable workflow runs when durable workflows are on, directly otherwise", async () => {
  const { runIssue, setDurableIssueRunner } = await import("../src/orchestrator.mjs");
  const seen = [];
  setDurableIssueRunner(async (args) => (seen.push(args.issue.number), { status: "pr_open", issue: args.issue.number }));
  try {
    assert.deepEqual(await runIssue({ issue: { number: 9 }, repoConfig: { owner: "o", name: "r" } }), { status: "pr_open", issue: 9 });
    assert.deepEqual(seen, [9]);
  } finally {
    setDurableIssueRunner(null);
  }
  const src = fs.readFileSync(new URL("../workflows/issue-pipeline.ts", import.meta.url), "utf8");
  assert.match(src, /"use workflow"/);
  assert.match(src, /maxRetries = 1/);
});

test("durable PR Pilot: one run per open factory PR; the workflow loops until merged or closed", async () => {
  const { openPrsAwaitingPilot } = await import("../src/durable-steps.mjs");
  const items = [
    { repo: "o/r", issueNumber: 1, stage: "pr_open", prNumber: 11 },
    { repo: "o/r", issueNumber: 2, stage: "ready_for_review", prNumber: 12 },
    { repo: "o/r", issueNumber: 3, stage: "pr_open", prNumber: 13, durablePrPilot: true },
    { repo: "o/r", issueNumber: 4, stage: "merged", prNumber: 14 },
  ];
  assert.deepEqual(openPrsAwaitingPilot(items, "o/r").map((i) => i.prNumber), [11, 12]);
  const src = fs.readFileSync(new URL("../workflows/pr-pilot.ts", import.meta.url), "utf8");
  assert.match(src, /if \(state !== "open"\) \{[\s\S]*?return \{ state \};/);
  assert.match(src, /sleep\("5m"\)/);
});

test("durable PR Pilot hands the PR back to the regular pass whenever its run ends", () => {
  const src = fs.readFileSync(new URL("../workflows/pr-pilot.ts", import.meta.url), "utf8");
  assert.equal((src.match(/await release\(input\)/g) || []).length, 2, "released on merge/close and when giving up");
});

test("durable runs wake on webhooks: PR Pilot on CI/review events for its PR, after-merge on finished deploy runs", async () => {
  const pp = fs.readFileSync(new URL("../workflows/pr-pilot.ts", import.meta.url), "utf8");
  assert.match(pp, /createHook<\{ event: string \}>\(\{ token: prWakeToken\(input\.repo, input\.pr\) \}\)/);
  assert.match(pp, /Promise\.race\(\[nextWake\.then\(\(\) => true\), sleep\("5m"\)/);
  const am = fs.readFileSync(new URL("../workflows/after-merge.ts", import.meta.url), "utf8");
  assert.match(am, /token: deployWakeToken\(input\.repo, input\.issue\)/);
  assert.match(am, /Promise\.race\(\[nextWake\.then\(\(\) => true\), sleep\("2m"\)/);
});

test("crash recovery: interrupted durable runs are resumed by the engine, not cancelled; start-up resume leaves them alone", () => {
  const du = fs.readFileSync(new URL("../src/durable.ts", import.meta.url), "utf8");
  assert.match(du, /const cancelOrphans = process\.env\.FACTORY_DURABLE_CANCEL_ORPHANS === "true";/, "cancelling is only an opt-in escape hatch");
  assert.match(du, /UPDATE graphile_worker\._private_jobs\s+SET locked_at = NULL/, "the previous process's job locks are released");
  assert.match(du, /durableIssueRun: true/);
  const app = fs.readFileSync(new URL("../src/app.ts", import.meta.url), "utf8");
  assert.match(app, /if \(durableOk && \(status === "running" \|\| status === "pending" \|\| \(status == null && clearedLeases === 0\)\)\) return false;/, "start-up resume leaves an issue to its durable run while that run is still running");
});

test("redeploy mid-fix: an interrupted Gate B rework resumes on its defect list, even though the fixer's partial edits changed the diff", async () => {
  const { resolveResumeStage } = await import("../src/orchestrator.mjs");
  const rework = { stage: "gate_b_rework", implCompleted: true, gateBDiffHash: "before-fix", gateBVerdict: { verdict: "FAIL", defects: [{ issue: "x" }] } };
  assert.equal(resolveResumeStage({ resumed: true, existingItem: rework, currentDiffHash: "before-fix", changedFilesCount: 3 }), "gate_b_rework");
  assert.equal(resolveResumeStage({ resumed: true, existingItem: rework, currentDiffHash: "partly-fixed", changedFilesCount: 3 }), "gate_a", "changed diff without an interruption: verify again");
  assert.equal(resolveResumeStage({ resumed: true, existingItem: { ...rework, interruptedAt: "2026-11-28T04:00:00Z" }, currentDiffHash: "partly-fixed", changedFilesCount: 3 }), "gate_b_rework", "interrupted mid-fix: continue fixing the same defects");
  const app = fs.readFileSync(new URL("../src/app.ts", import.meta.url), "utf8");
  assert.match(app, /interruptedAt: new Date\(\)\.toISOString\(\)/, "shutdown marks active issues interrupted");
  assert.match(app, /await saveCheckpoint\(\{ worktreePath, issueNumber: it\.issueNumber \}\)/, "and checkpoints their worktrees before stopping the agents");
});
