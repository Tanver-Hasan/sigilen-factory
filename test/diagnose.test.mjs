import assert from "node:assert/strict";
import test from "node:test";
import { diagnoseIssue, summarizeHealth } from "../src/diagnose.mjs";
import { recordNotStarted } from "../src/orchestrator.mjs";

const NOW = Date.parse("2026-11-29T02:00:00Z");
const at = (minAgo) => new Date(NOW - minAgo * 60_000).toISOString();
const d = (input) => diagnoseIssue({ now: NOW, ...input });

test("a pipeline that is running says what it is doing; one that only claims to be running is called stuck", () => {
  const item = { issueNumber: 1, title: "Add thing", stage: "implementing", updatedAt: at(3) };
  const running = d({ item, live: { pipeline: { currentStep: "Implementer writing code", activeDriver: "claude", activeModel: "opus", updatedAt: at(1) }, workers: [{}] } });
  assert.equal(running.state, "running");
  assert.match(running.headline, /Implementer writing code \(claude\/opus\)/);

  const ghost = d({ item: { ...item, updatedAt: at(45) }, live: { pipeline: { currentStep: "Gate A", updatedAt: at(45) }, workers: [] } });
  assert.equal(ghost.state, "stuck");
  assert.match(ghost.headline, /no agent or check is running and nothing has happened for 45 min/);

  const lost = d({ item: { ...item, stage: "gate_b", updatedAt: at(50), interruptedAt: at(50) }, drivers: {}, claimsOn: false });
  assert.equal(lost.state, "stuck");
  assert.match(lost.headline, /Recorded as gate b, but nothing is running/);
  assert.match(lost.next, /Claims are switched off/);
  assert.ok(lost.facts.some((f) => /interrupted by a restart 50 min ago/.test(f)));
});

test("waiting pipelines name what they wait for", () => {
  const dep = d({ item: { issueNumber: 2, stage: "waiting_dependency", waitingOn: [9], updatedAt: at(600) }, groundwork: { roots: [7], rootStatus: { 7: "building" } } });
  assert.deepEqual([dep.state, dep.waitingFor], ["waiting", "#7 (building)"]);
  const depBlocked = d({ item: { issueNumber: 2, stage: "waiting_dependency", waitingOn: [9] }, groundwork: { roots: [7], rootStatus: { 7: "needs_owner" } } });
  assert.equal(depBlocked.state, "blocked", "a chain whose root is stopped is not just waiting");

  const quota = d({ item: { issueNumber: 3, stage: "paused_rate_limit" }, drivers: { claude: { until: at(-30), reason: "subscription_rate_limit" }, cursor: { until: at(-600), reason: "subscription_rate_limit" } } });
  assert.equal(quota.state, "waiting");
  assert.match(quota.waitingFor, /claude until .* \(subscription_rate_limit\)/);
  assert.match(quota.next, /Resumes when claude is back/);

  const queued = d({ item: { issueNumber: 4, stage: "queued" }, events: [{ at: at(5), type: "not_started", data: { reason: "area_overlap_with_active_worker", detail: "same area as running work: dashboard" } }] });
  assert.match(queued.headline, /not started because: area overlap with active worker \(same area as running work: dashboard\)/);
  const noReason = d({ item: { issueNumber: 5, stage: "approved" }, slots: { used: 3, max: 3 } });
  assert.equal(noReason.waitingFor, "a free slot (3 of 3 in use)");
});

test("pull requests show PR Pilot's last decision, and a stop shows as needing the owner", () => {
  const open = d({ item: { issueNumber: 6, stage: "pr_open", prNumber: 60, lastPilotAction: "ci_pending", lastPilotAt: at(4), updatedAt: at(4), durablePrPilot: true } });
  assert.equal(open.state, "waiting");
  assert.match(open.headline, /PR #60 is open; PR Pilot's last decision: ci pending \(4 min ago\)/);
  const silent = d({ item: { issueNumber: 6, stage: "pr_open", prNumber: 60, updatedAt: at(500) } });
  assert.equal(silent.state, "stuck", "an open pull request nobody has decided anything about for hours");
  const stopped = d({ item: { issueNumber: 6, stage: "pr_open", prNumber: 60, stopRepeating: true } });
  assert.equal(stopped.state, "needs_owner");
});

test("blocked issues carry the reason, the research verdict and the last problem", () => {
  const b = d({
    item: { issueNumber: 7, stage: "blocked", reason: "Gate A failed (change-size): 1980 lines", unblock: { action: "needs_owner", rootCause: "two slices in one change" }, failures: [{ text: "Gate A failed (change-size)" }] },
    // Oldest first, as the event log returns it: the latest problem is the one reported.
    events: [
      { at: at(900), type: "log", data: { level: "warn", event: "issue_readiness_warning" } },
      { at: at(9), type: "log", data: { level: "warn", event: "gate_a_retry_fixer", reason: "change-size" } },
    ],
    groundwork: { holdsUp: [8, 9] },
  });
  assert.equal(b.state, "needs_owner");
  assert.match(b.headline, /Blocked: Gate A failed \(change-size\)/);
  assert.deepEqual(b.lastProblem, { at: at(9), event: "gate_a_retry_fixer", detail: "change-size" });
  assert.ok(b.facts.some((f) => f === "holds up 2 issue(s): #8, #9"));
  assert.ok(b.facts.some((f) => /research agent: needs_owner \(two slices/.test(f)));
});

test("the health list is worst first and leaves finished work out", () => {
  const list = [
    d({ item: { issueNumber: 1, stage: "deployed" } }),
    d({ item: { issueNumber: 2, stage: "queued" } }),
    d({ item: { issueNumber: 3, stage: "gate_a", updatedAt: at(90) } }),
    d({ item: { issueNumber: 4, stage: "blocked", reason: "x" } }),
  ];
  const h = summarizeHealth(list);
  assert.deepEqual(h.pipelines.map((p) => [p.issue, p.state]), [[3, "stuck"], [4, "blocked"], [2, "waiting"]]);
  assert.deepEqual(h.counts, { stuck: 1, blocked: 1, waiting: 1 });
});

test("why a queued issue was not started is written to its event log once per reason", () => {
  const events = [];
  const state = { recordEvent: (_repo, n, type, data) => events.push({ n, type, ...data }) };
  const seen = new Map();
  const skipped = [
    { issue: { number: 10, labels: ["factory:queued"] }, reason: "waiting_on_dependencies", openDeps: [20, 21] },
    { issue: { number: 11, labels: ["factory:queued"] }, reason: "area_overlap_with_active_worker", conflictingAreas: ["dashboard"] },
    { issue: { number: 12, labels: [] }, reason: "missing_queued_label" },
  ];
  recordNotStarted({ state, repoFull: "o/r", skipped, queuedLabel: "factory:queued", seen });
  assert.deepEqual(events, [
    { n: 10, type: "not_started", reason: "waiting_on_dependencies", detail: "waits for #20, #21" },
    { n: 11, type: "not_started", reason: "area_overlap_with_active_worker", detail: "same area as running work: dashboard" },
  ]);
  recordNotStarted({ state, repoFull: "o/r", skipped, queuedLabel: "factory:queued", seen });
  assert.equal(events.length, 2, "the same reason is not written again");
  recordNotStarted({ state, repoFull: "o/r", skipped: [{ ...skipped[0], openDeps: [21] }], queuedLabel: "factory:queued", seen });
  assert.equal(events.length, 3, "a changed reason is");
});

test("an interrupted issue with every slot in use is waiting for a slot, not stuck", () => {
  const item = { issueNumber: 1039, stage: "implementing", updatedAt: at(120) };
  const full = d({ item, slots: { used: 3, max: 3 } });
  assert.deepEqual([full.state, full.waitingFor], ["waiting", "a free slot (3 of 3 in use)"]);
  assert.equal(d({ item, slots: { used: 1, max: 3 } }).state, "stuck", "with a slot free and nothing running for two hours it is stuck");
});
