import assert from "node:assert/strict";
import test from "node:test";
import { computeScorecard } from "../src/scorecard.mjs";

test("scorecard: attempts and fixer runs per shipped issue, first pass, Gate B rejections and misses, deploy failure", () => {
  const a = (issueNumber, outcome, extra = {}) => ({ repo: "o/r", issueNumber, outcome, verdicts: [], roles: { fixers: [] }, ...extra });
  const attempts = [
    a(1, "blocked", { blockClass: "factory", verdicts: [{ passed: false }] }),
    a(1, "deployed", { gateARetries: 1, verdicts: [{ passed: true }], roles: { fixers: [{}, {}] }, ciFirstResult: "success" }),
    a(2, "merged", { gateARetries: 0, gateBCycles: 1, verdicts: [{ passed: true }], reviewFindingRounds: 1, ciFirstResult: "failure" }),
    a(3, "blocked", { blockClass: "code" }),
  ];
  const items = [
    { stage: "deployed", timeline: { claimedAt: "2026-11-28T10:00:00Z", implementedAt: "2026-11-28T11:30:00Z" } },
    { stage: "deploy_failed", timeline: {} },
  ];
  const s = computeScorecard({ attempts, items, findingStats: { security: { kept: 3, dropped: 1 } } });
  assert.equal(s.implement.shippedIssues, 2);
  assert.equal(s.implement.attemptsPerShippedIssue, 1.5, "issue 1 took two attempts, issue 2 one");
  assert.equal(s.implement.firstPassPct, 50);
  assert.equal(s.implement.medianMinutes, 90);
  assert.equal(s.gateB.rejectedPct, 33.3);
  assert.equal(s.gateB.missPct, 50, "issue 2 needed a review round after Gate B passed");
  assert.deepEqual(s.gateB.findingsByCategory.security, { kept: 3, dropped: 1, keptPct: 75 });
  assert.equal(s.fixer.runsPerShippedIssue, 1);
  assert.equal(s.prPilot.ciFirstPassPct, 50);
  assert.equal(s.deploy.changeFailurePct, 50);
  assert.deepEqual(s.blocks.byClass, { factory: 1, code: 1 });
});
