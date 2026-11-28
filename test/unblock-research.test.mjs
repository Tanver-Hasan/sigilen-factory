import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { researchContext } from "../src/shepherd.mjs";
import { StateStore } from "../src/state.mjs";
import { blockKey, buildEvidence, decideUnblock, formatDiagnosis, normalizeDiagnosis, researchBlockedIssues, selectUnblockCandidates } from "../src/unblock-research.mjs";

const labels = { queued: "factory:queued", inProgress: "factory:in-progress", blocked: "factory:blocked", needsApproval: "needs-owner-approval" };
const repoConfig = { owner: "o", name: "r", defaultBranch: "main" };
const RETRY = { root_cause: "The fixer kept re-running the whole suite instead of the one failing test.", evidence: ["packages/server/src/x.test.ts: the tenant case fails"], action: "retry_with_plan", confidence: "high", plan: ["1. Add the tenant check in createX", "2. Run only vp test packages/server/src/x.test.ts"], lesson: "Run the single failing test, not the whole suite." };

function setup(items) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-unblock-"));
  const state = new StateStore(path.join(dir, "state.json"));
  for (const it of items) state.upsertItem("o/r", it.issueNumber, { title: `Issue ${it.issueNumber}`, ...it });
  const calls = { labels: [], comments: [], reruns: [], deferred: [], lessons: [], gaps: [], prompts: [] };
  const run = (answers, extra = {}) =>
    researchBlockedIssues({
      config: { labels, runtime: {} },
      repoConfig,
      state,
      basePath: dir,
      extractJson: (t) => JSON.parse(t),
      invoke: async (p) => {
        calls.prompts.push(p);
        const a = answers.shift();
        return a === null ? { ok: false, stderr: "rate limit" } : { ok: true, stdout: JSON.stringify(a), driver: "claude" };
      },
      api: {
        editIssueLabels: async (o, n, issue, change) => calls.labels.push({ issue, ...change }),
        commentOnIssue: async (o, n, issue, body) => calls.comments.push({ issue, body }),
        rerunFailedRuns: async (...a) => (calls.reruns.push(a), 1),
        fetchIssueStates: async (o, n, nums) => new Map(nums.map((x) => [x, x === 90 ? "OPEN" : "CLOSED"])),
      },
      deferForPrerequisites: async (a) => calls.deferred.push(a),
      onLesson: (repo, issue, lesson) => calls.lessons.push({ issue, lesson }),
      onHarnessGap: (repo, issue, gap) => calls.gaps.push({ issue, gap }),
      limit: 5,
      ...extra,
    });
  return { state, calls, run, cleanup: () => (state.close(), fs.rmSync(dir, { recursive: true, force: true })) };
}

test("a blocked issue is researched and retried with the research agent's plan instead of waiting for the owner", async () => {
  const s = setup([{ issueNumber: 7, stage: "blocked", reason: "Gate A failed (affected-test) after 3 fix retries", body: "Add the tenant check" }]);
  try {
    const done = await s.run([RETRY]);
    assert.deepEqual(done, [{ issue: 7, action: "retry_with_plan" }]);
    const item = s.state.getItem("o/r", 7);
    assert.equal(item.stage, "approved", "back in the queue for a build");
    assert.equal(item.reason, "");
    assert.match(item.retryPlan, /1\. Add the tenant check in createX/);
    assert.equal(item.unblock.moves, 1);
    assert.deepEqual(s.calls.labels[0], { issue: 7, add: [labels.queued], remove: [labels.blocked, labels.inProgress, labels.needsApproval] });
    assert.match(s.calls.comments[0].body, /Why this stopped \(research agent\)/);
    assert.match(s.calls.comments[0].body, /The factory is retrying with the plan below/);
    assert.deepEqual(s.calls.lessons, [{ issue: 7, lesson: RETRY.lesson }]);
    // The research run is read-only and gets the block reason as evidence.
    assert.equal(s.calls.prompts[0].readOnly, true);
    assert.match(s.calls.prompts[0].prompt, /Gate A failed \(affected-test\) after 3 fix retries/);
    assert.equal(s.state.listEvents("o/r", 7).some((e) => e.type === "unblock_research" && e.data.action === "retry_with_plan"), true);
  } finally {
    s.cleanup();
  }
});

test("research never loops: the same block is researched once, and an issue is moved on at most twice", async () => {
  const s = setup([{ issueNumber: 7, stage: "blocked", reason: "Gate A failed (lint) after 3 fix retries" }]);
  try {
    await s.run([RETRY]);
    // Blocked again for the same reason: not researched again, it waits for the owner.
    s.state.upsertItem("o/r", 7, { stage: "blocked", reason: "Gate A failed (lint) after 3 fix retries" });
    assert.deepEqual(await s.run([RETRY]), []);
    // A different block is researched (second and last automatic move).
    s.state.upsertItem("o/r", 7, { stage: "blocked", reason: "Independent Verifier rejected after 2 cycles" });
    assert.deepEqual(await s.run([RETRY]), [{ issue: 7, action: "retry_with_plan" }]);
    s.state.upsertItem("o/r", 7, { stage: "blocked", reason: "The implementer was stopped because the same tool call kept repeating" });
    assert.deepEqual(await s.run([RETRY]), [], "no third automatic move");
    assert.equal(blockKey("Gate A failed after 3 fix retries on abc1234def"), blockKey("Gate A failed after 2 fix retries on 99fe012aa1"), "numbers and hashes do not make a new block");
  } finally {
    s.cleanup();
  }
});

test("plain code has the last word on what the diagnosis may do", () => {
  const d = (over) => normalizeDiagnosis({ ...RETRY, ...over });
  assert.equal(normalizeDiagnosis({ action: "delete_the_tests" }), null, "unknown actions are rejected");
  assert.equal(decideUnblock(null, { reason: "x" }).action, "needs_owner");
  assert.equal(decideUnblock(d({}), { reason: "Gate A failed" }).action, "retry_with_plan");
  assert.equal(decideUnblock(d({ confidence: "low" }), { reason: "Gate A failed" }).action, "needs_owner");
  assert.equal(decideUnblock(d({ plan: [] }), { reason: "Gate A failed" }).action, "needs_owner");
  assert.equal(decideUnblock(d({}), { reason: "gate-integrity: scripts/ci-audit-baseline.json was edited" }).action, "needs_owner", "gate tampering is never retried automatically");
  assert.equal(decideUnblock(d({}), { reason: "The issue text contains what looks like a secret" }).action, "needs_owner");
  assert.equal(decideUnblock(d({ action: "rerun_ci" }), { reason: "CI failed" }).action, "needs_owner", "no PR, nothing to re-run");
  assert.equal(decideUnblock(d({ action: "rerun_ci" }), { reason: "CI failed", prNumber: 5 }).action, "rerun_ci");
  assert.deepEqual(decideUnblock(d({ action: "wait_for", wait_for: [90, 91, 7] }), { issueNumber: 7, reason: "x" }, { openIssues: new Set([90]) }), { action: "wait_for", waitFor: [90] });
  assert.equal(decideUnblock(d({ action: "wait_for", wait_for: [91] }), { issueNumber: 7, reason: "x" }, { openIssues: new Set() }).action, "needs_owner");
});

test("each action is carried out: CI re-run, waiting on open issues, a question for the owner, a factory problem", async () => {
  const s = setup([
    { issueNumber: 1, stage: "blocked", prNumber: 44, headSha: "abc", reason: "Factory PR #44: CI failed (Verify / Checks: CANCELLED) but no job log is available", updatedAt: "2026-01-01" },
    { issueNumber: 2, stage: "blocked", reason: "Cannot build: organizations table is missing" },
    { issueNumber: 3, stage: "blocked", reason: "Independent Verifier rejected after 2 cycles: scope unclear" },
    { issueNumber: 4, stage: "blocked", reason: "vp: command not found in the worker" },
    { issueNumber: 5, stage: "blocked", reason: "Gate A failed", deferred: true },
    { issueNumber: 6, stage: "blocked", reason: "Gate A failed twice" },
  ]);
  try {
    const done = await s.run(
      [
        { root_cause: "The runner restarted; the run was cancelled.", action: "rerun_ci", confidence: "high" },
        { root_cause: "It builds on #90.", action: "wait_for", confidence: "high", wait_for: [90, 91] },
        { root_cause: "Two readings of the criteria.", action: "needs_owner", question: "Soft or hard delete?", recommendation: "Soft delete, as members do.", options: ["Soft", "Hard"] },
        { root_cause: "The worker image lacks vp.", action: "factory_problem", harness_gap: { kind: "missing_tool", detail: "vp is not installed in the worker image", suggestion: "Install vp in Dockerfile.worker" } },
        null,
      ],
      { live: new Set() }
    );
    assert.deepEqual(done.map((d) => `${d.issue}:${d.action}`).sort(), ["1:rerun_ci", "2:wait_for", "3:needs_owner", "4:factory_problem", "6:research_failed"], "the deferred issue is left alone");

    assert.equal(s.state.getItem("o/r", 1).stage, "pr_open", "back with PR Pilot");
    assert.deepEqual(s.calls.reruns[0], ["o", "r", "abc"]);
    assert.deepEqual(s.calls.deferred[0].existing, [90], "only the issue that is still open");
    assert.equal(s.state.getItem("o/r", 3).stage, "blocked");
    assert.equal(s.state.getItem("o/r", 3).unblock.question, "Soft or hard delete?");
    assert.ok(s.calls.labels.some((l) => l.issue === 3 && l.add?.includes(labels.needsApproval)));
    assert.match(s.calls.comments.find((c) => c.issue === 3).body, /\*\*Question:\*\* Soft or hard delete\?[\s\S]*\*\*Recommendation:\*\* Soft delete/);
    assert.equal(s.state.getItem("o/r", 4).stage, "blocked");
    assert.equal(s.calls.gaps[0].gap.kind, "missing_tool");
    // A research run that itself failed leaves the block unresearched, so a later pass tries again.
    assert.equal(s.state.getItem("o/r", 6).unblock, undefined);
    assert.deepEqual(selectUnblockCandidates({ items: s.state.listItems(), repoFull: "o/r" }).map((i) => i.issueNumber), [6]);
  } finally {
    s.cleanup();
  }
});

test("evidence and the diagnosis comment are bounded and say what was not acted on", () => {
  const item = { reason: "Gate A failed", fixRetries: 3, changedFiles: ["a.ts"], linesChanged: 40, fixRejections: ["lint still failing"], taskBrief: { markdown: "## Task brief\n- [ ] works" }, implSummary: "Added the check" };
  const ev = buildEvidence({ item, cause: "Gate A", failures: "- 3× gate_a (lint): unused import", outputs: [{ name: "fixer", tail: "x".repeat(9000) }] });
  assert.match(ev, /### Why the factory stopped \(Gate A\)/);
  assert.match(ev, /Earlier failures on this issue/);
  assert.match(ev, /The task brief it was working from/);
  assert.ok(ev.length <= 16_000);
  const diag = normalizeDiagnosis(RETRY);
  const md = formatDiagnosis(diag, { action: "needs_owner", downgraded: "the research agent's confidence was low" });
  assert.match(md, /Not acted on automatically: the research agent's confidence was low/);
  assert.match(md, /The plan it proposed/);
});

test("pull-request fixers get the task brief and the unblock plan", () => {
  const item = { taskBrief: { markdown: "## Task brief (from the factory's research agent)\n\n### Definition of done\n- [ ] returns 404 across tenants" }, retryPlan: "1. Add the tenant check" };
  const text = researchContext("Original issue text", item);
  assert.match(text, /^Original issue text/);
  assert.match(text, /Definition of done/);
  assert.match(text, /Plan from the research agent after the last block \(follow it\)\n1\. Add the tenant check/);
  assert.equal(researchContext("Body", {}), "Body");
});
