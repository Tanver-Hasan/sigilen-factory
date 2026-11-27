import assert from "node:assert/strict";
import test from "node:test";
import { parseDependencies, planBacklog, selectModelTier } from "../src/scheduler.mjs";
import { runRollingWorkerPool } from "../src/orchestrator.mjs";

const LABELS = {
  queued: "factory:queued",
  inProgress: "factory:in-progress",
  readyForReview: "factory:ready-for-review",
  blocked: "factory:blocked",
  needsApproval: "needs-owner-approval",
};

test("parseDependencies extracts ## Dependencies and inline clauses, ignoring self and None", () => {
  const body = `
## Scope
- Cut log volume (with #364)

## Acceptance criteria
- [ ] Pass checks

## Dependencies
#358, #1137, #410.
`;
  assert.deepEqual(parseDependencies(body, 1137), [358, 410]);
  assert.deepEqual(parseDependencies("## Dependencies\nNone.\n", 10), []);
  assert.deepEqual(parseDependencies("This task depends on #12 and is blocked by #99.", 10), [12, 99]);
});

test("planBacklog filters blocked/approval/open-dep items and orders by phase then priority", () => {
  const issues = [
    {
      number: 200,
      title: "Phase 2 P1",
      state: "OPEN",
      labels: ["phase-2", "priority:P1"],
      body: "",
      hasOpenPr: false,
    },
    {
      number: 201,
      title: "Phase 1 P2",
      state: "OPEN",
      labels: ["phase-1", "priority:P2"],
      body: "## Dependencies\n#100",
      hasOpenPr: false,
    },
    {
      number: 202,
      title: "Phase 1 P1",
      state: "OPEN",
      labels: ["phase-1", "priority:P1"],
      body: "",
      hasOpenPr: false,
    },
    {
      number: 203,
      title: "Needs approval",
      state: "OPEN",
      labels: ["phase-0", "priority:P0", "needs-owner-approval"],
      body: "",
      hasOpenPr: false,
    },
    {
      number: 204,
      title: "Waiting on open dep",
      state: "OPEN",
      labels: ["phase-0", "priority:P1"],
      body: "## Dependencies\n#101",
      hasOpenPr: false,
    },
    {
      number: 205,
      title: "Has open PR",
      state: "OPEN",
      labels: ["phase-0", "priority:P1"],
      body: "",
      hasOpenPr: true,
    },
    {
      number: 206,
      title: "Already closed",
      state: "CLOSED",
      labels: ["phase-0"],
      body: "",
      hasOpenPr: false,
    },
  ];

  const states = new Map([
    [100, "CLOSED"],
    [101, "OPEN"],
  ]);

  const { eligible, skipped } = planBacklog({
    issues,
    issueStates: states,
    labelsConfig: LABELS,
  });

  assert.deepEqual(
    eligible.map((e) => e.issue.number),
    [202, 201, 200]
  );

  const skipMap = new Map(skipped.map((s) => [s.issue.number, s.reason]));
  assert.equal(skipMap.get(203), "needs_owner_approval");
  assert.equal(skipMap.get(204), "waiting_on_dependencies");
  assert.equal(skipMap.get(205), "open_pr_exists");
  assert.equal(skipMap.get(206), "already_closed");
});

test("planBacklog skips overlapping areas when another worker is active", () => {
  const { eligible, skipped } = planBacklog({
    issues: [
      { number: 1, title: "CP A", state: "OPEN", labels: ["control-plane"], body: "" },
      { number: 2, title: "UI B", state: "OPEN", labels: ["dashboard"], body: "" },
    ],
    issueStates: new Map(),
    labelsConfig: LABELS,
    activeIssues: [{ number: 99, labels: ["control-plane"] }],
  });

  assert.deepEqual(
    eligible.map((e) => e.issue.number),
    [2]
  );
  assert.equal(skipped[0].reason, "area_overlap_with_active_worker");
});

test("selectModelTier routes security/P0/P1 to high, docs to fast, rest to standard", () => {
  assert.equal(selectModelTier(["priority:P1"]), "high");
  assert.equal(selectModelTier(["security", "priority:P3"]), "high");
  assert.equal(selectModelTier(["documentation", "priority:P3"]), "fast");
  assert.equal(selectModelTier(["priority:P2", "dashboard"]), "standard");
});

test("runRollingWorkerPool refills freed slots immediately without waiting for slowest task", async () => {
  const queue = [
    { number: 1, delayMs: 80, driver: "claude" },
    { number: 2, delayMs: 15, driver: "cursor" },
    { number: 3, delayMs: 15, driver: "antigravity" },
  ];
  const timeline = [];
  let cursorIdx = 0;

  const { results, hitRateLimit } = await runRollingWorkerPool({
    maxParallel: 2,
    maxItems: 3,
    claimNext: async () => {
      if (cursorIdx >= queue.length) return null;
      const item = queue[cursorIdx++];
      return { issue: { number: item.number }, delayMs: item.delayMs, driver: item.driver };
    },
    runTask: async ({ issue, delayMs }) => {
      timeline.push(`start:${issue.number}`);
      await new Promise((r) => setTimeout(r, delayMs));
      timeline.push(`end:${issue.number}`);
      return { status: "pr_open", issue: issue.number };
    },
  });

  assert.equal(hitRateLimit, false);
  assert.equal(results.length, 3);
  // Task 3 must start BEFORE slow task 1 ends (proves rolling pool, not wave barrier)
  assert.ok(
    timeline.indexOf("start:3") < timeline.indexOf("end:1"),
    `Expected start:3 before end:1, got ${timeline.join(" -> ")}`
  );
});
