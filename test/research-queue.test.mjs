import assert from "node:assert/strict";
import test from "node:test";
import { diagnoseIssue } from "../src/diagnose.mjs";
import { buildBlockedList } from "../src/ops.mjs";
import { buildResearchQueue, outcomeAfterResearch, researchState } from "../src/research-queue.mjs";
import { blockKey } from "../src/unblock-research.mjs";

const REPO = "o/r";
const NOW = Date.parse("2026-11-30T01:00:00Z");
const at = (minAgo) => new Date(NOW - minAgo * 60_000).toISOString();
const reason = "Independent Verifier rejected after 2 cycles: three earlier findings are still present.";
const item = (n, extra = {}) => ({ repo: REPO, issueNumber: n, title: `Issue ${n}`, stage: "blocked", reason, updatedAt: at(5), ...extra });

test("a stopped issue is with the research agent until this stop has been researched or its moves are used up", () => {
  assert.equal(researchState(item(1)), "waiting");
  assert.equal(researchState(item(1), { running: new Set([1]) }), "running");
  assert.equal(researchState(item(1, { unblock: { key: blockKey(reason), action: "needs_owner", moves: 0 } })), null, "researched already");
  assert.equal(researchState(item(1, { unblock: { key: "an-older-stop", action: "retry_with_plan", moves: 1 } })), "waiting", "a new stop is researched again");
  assert.equal(researchState(item(1, { unblock: { key: "an-older-stop", action: "retry_with_plan", moves: 2 } })), null, "moved as often as it may be");
  assert.equal(researchState(item(1, { deferred: true })), null);
  assert.equal(researchState(item(1, { stage: "implementing" })), null);
  assert.equal(researchState(item(1, { stage: "needs_owner_approval" })), "waiting", "a question an agent stopped to ask is researched before it reaches the owner");
});

test("the queue shows what waits, what is being researched, what was decided and what is left for the owner", () => {
  const items = [
    item(1093, { holdsUp: [] }),
    item(1130, { holdsUp: [1140, 1150], updatedAt: at(2) }),
    item(1350),
    item(997, { stage: "pr_open", prNumber: 1351, reason: "", unblock: { key: "k", at: at(600), action: "retry_with_plan", moves: 1, rootCause: "The guide edit was reverted.", driver: "claude" }, retryPlan: "The research agent diagnosed the last block: x\n\nFollow this plan:\n1. Leave the guides alone.\n2. Re-run the review." }),
    item(1012, { stage: "deployed", reason: "", unblock: { key: "k", at: at(900), action: "rerun_ci", moves: 1, rootCause: "A cancelled run." } }),
    item(474, { unblock: { key: blockKey(reason), at: at(120), action: "needs_owner", moves: 0, rootCause: "Two valid designs.", question: "Alert on every admin change, or only on role changes?", recommendation: "Every admin change." } }),
    item(1155, { unblock: { key: blockKey(reason), at: at(300), action: "factory_problem", moves: 0, rootCause: "The gate misfires." } }),
    item(900, { unblock: { key: "old", at: at(60 * 24 * 10), action: "retry_with_plan", moves: 2 } }),
    { repo: "o/other", issueNumber: 5, stage: "blocked", reason },
  ];
  const q = buildResearchQueue({ items, repoFull: REPO, running: new Set([1350]), now: NOW, budget: { total: 3, limit: 40, byKind: { unblock: 2, task_brief: 1 } } });
  assert.deepEqual(q.researching.map((e) => e.issue), [1350]);
  assert.deepEqual(q.waiting.map((e) => e.issue), [1130, 1093], "the one that holds up other issues is first");
  assert.deepEqual(q.forYou.map((e) => [e.issue, e.verdict]), [[474, "needs_owner"], [1155, "factory_problem"]]);
  assert.equal(q.forYou[0].question, "Alert on every admin change, or only on role changes?");
  assert.deepEqual(q.handled.map((e) => [e.issue, e.outcome.text]), [[997, "Pull request #1351 open"], [1012, "Finished"]]);
  assert.equal(q.handled[0].plan, "1. Leave the guides alone. 2. Re-run the review.", "the plan without its preamble");
  assert.deepEqual(q.leftAlone.map((e) => [e.issue, e.why]), [[900, "research has already moved it 2 times"]]);
  assert.deepEqual(q.counts, { waiting: 2, researching: 1, forYou: 2, handled: 2, leftAlone: 1 });
  assert.deepEqual(q.record, { hours: 72, researched: 4, verdicts: { retry_with_plan: 1, rerun_ci: 1, needs_owner: 1, factory_problem: 1 }, movedOn: 2, reachedPullRequest: 2 });
  assert.deepEqual(q.budget, { used: 3, limit: 40, byKind: { unblock: 2, task_brief: 1 } });
});

test("what became of an issue after research is read from the stage it is in now", () => {
  assert.equal(outcomeAfterResearch({ stage: "approved" }).text, "Back in the queue");
  assert.equal(outcomeAfterResearch({ stage: "gate_b_rework" }).text, "Being built again");
  assert.deepEqual(outcomeAfterResearch({ stage: "blocked", unblock: { action: "retry_with_plan" } }), { kind: "you", text: "Blocked again" });
  assert.equal(outcomeAfterResearch({ stage: "waiting_dependency", waitingOn: [7, 8] }).text, "Waiting for #7, #8");
});

test("the Blocked list and Pipeline health say when the research agent has an issue", () => {
  const blocked = buildBlockedList({ items: [item(1), item(2, { unblock: { key: blockKey(reason), action: "needs_owner", moves: 0 } })], withResearch: (it) => researchState(it) });
  assert.deepEqual(blocked.entries.map((e) => [e.issue, e.withResearch]).sort(), [[1, "waiting"], [2, null]]);
  assert.equal(blocked.withResearch, 1);

  const d = diagnoseIssue({ item: item(1), researchPending: "waiting", now: NOW });
  assert.equal(d.state, "waiting", "not shown as blocked while research is about to look at it");
  assert.match(d.headline, /^Handed to the research agent:/);
  assert.equal(diagnoseIssue({ item: item(1), researchPending: "running", now: NOW }).waitingFor, "the research agent");
  assert.equal(diagnoseIssue({ item: item(1), researchPending: null, now: NOW }).state, "blocked");
});
