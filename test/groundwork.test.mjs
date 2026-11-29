import assert from "node:assert/strict";
import test from "node:test";
import { groundworkActions, groundworkPlan, heldUpBy, prerequisiteStatus } from "../src/groundwork.mjs";
import { tendGroundwork } from "../src/orchestrator.mjs";
import { planBacklog } from "../src/scheduler.mjs";
import { selectUnblockCandidates } from "../src/unblock-research.mjs";

const LABELS = { queued: "factory:queued", inProgress: "factory:in-progress", readyForReview: "factory:ready-for-review", blocked: "factory:blocked", needsApproval: "needs-owner-approval" };
const REPO = "o/r";
const waiting = (n, on) => ({ repo: REPO, issueNumber: n, stage: "waiting_dependency", waitingOn: on, title: `#${n}` });

test("groundwork is built before work nothing waits for, counted through the whole chain", () => {
  const issue = (number, labels, body = "") => ({ number, title: `#${number}`, state: "OPEN", labels: ["factory:queued", ...labels], body });
  const { eligible } = planBacklog({
    issues: [
      issue(10, ["priority:P1"], "Depends on #20"),
      issue(11, ["priority:P3"], "Depends on #10"),
      issue(12, ["priority:P3"], "Depends on #11"),
      issue(20, ["priority:P3"]), // holds up 10 directly and 11, 12 through it
      issue(30, ["priority:P0"]), // urgent, but nothing waits for it
    ],
    issueStates: new Map([[20, "OPEN"], [10, "OPEN"], [11, "OPEN"]]),
    labelsConfig: LABELS,
  });
  assert.deepEqual(eligible.map((e) => [e.issue.number, e.unblocks]), [[20, 3], [30, 0]], "the root of a three-issue chain goes ahead of an unrelated P0");

  const held = heldUpBy([
    { number: 10, openDeps: [20], priorityRank: 1, phaseRank: 5 },
    { number: 11, openDeps: [10], priorityRank: 3, phaseRank: 2 },
  ]);
  assert.deepEqual(held.get(20), { count: 2, priorityRank: 1, phaseRank: 2 }, "the most urgent priority and phase anywhere in the chain");
});

test("each waiting chain is followed to the work that really holds it up", () => {
  const items = [
    waiting(1091, [1090, 1336]),
    waiting(1092, [1090, 1091]),
    waiting(1097, [1091, 1092]),
    waiting(1100, [1032, 344]),
    waiting(1129, [1349]),
    { repo: REPO, issueNumber: 1090, stage: "completed" },
    { repo: REPO, issueNumber: 1336, stage: "queued", title: "Config-side organization records" },
    { repo: REPO, issueNumber: 1349, stage: "blocked" },
  ];
  const issues = new Map([
    [1090, { state: "CLOSED", labels: [] }],
    [1336, { state: "OPEN", labels: ["factory:queued"], title: "Config-side organization records" }],
    [1091, { state: "OPEN", labels: ["factory:queued"] }],
    [1092, { state: "OPEN", labels: ["factory:queued"] }],
    [1032, { state: "OPEN", labels: ["needs-owner-approval"] }],
    [344, { state: "OPEN", labels: ["epic"] }],
    [1349, { state: "OPEN", labels: ["factory:blocked"] }],
  ]);
  const plan = groundworkPlan({ items, repoFull: REPO, issues, labels: LABELS });
  assert.deepEqual(plan.roots.map((r) => [r.issue, r.status, r.holdsUp]), [
    [1336, "building", [1091, 1092, 1097]],
    [344, "epic", [1100]],
    [1032, "needs_owner", [1100]],
    [1349, "blocked", [1129]],
  ]);
  assert.deepEqual(plan.waiting.find((w) => w.issue === 1097).roots, [1336], "1097 waits on 1091 and 1092, which both come down to 1336");
  assert.deepEqual(groundworkActions(plan).map((a) => [a.issue, a.action]), [[344, "drop_epic"], [1032, "ask_owner"], [1349, "research_first"]]);
});

test("a prerequisite's status is read from GitHub and the factory's record together", () => {
  const s = (issue, item) => prerequisiteStatus({ issue, item, labels: LABELS });
  assert.equal(s({ state: "CLOSED", labels: [] }, null), "done");
  assert.equal(s({ state: "CLOSED", labels: [] }, { stage: "merged" }), "building", "merged but not deployed yet still counts as on its way");
  assert.equal(s({ state: "OPEN", labels: ["deferred"] }, null), "needs_owner");
  assert.equal(s({ state: "OPEN", labels: [] }, null), "idle");
  assert.equal(s({ state: "OPEN", labels: [] }, { stage: "pr_open" }), "building");
  assert.equal(s(null, null), "unknown");
});

test("roots that will not move alone are acted on: an epic is dropped, the owner is told once, research goes first", async () => {
  const items = new Map([
    [1100, waiting(1100, [1032, 344])],
    [1129, waiting(1129, [1349])],
    [1349, { repo: REPO, issueNumber: 1349, stage: "blocked", reason: "x" }],
  ]);
  const state = {
    listItems: () => [...items.values()],
    getItem: (_repo, n) => items.get(n),
    upsertItem: (_repo, n, patch) => items.set(n, { ...(items.get(n) || {}), ...patch }),
  };
  const gh = { 1032: { state: "OPEN", labels: ["needs-owner-approval"], title: "Inbound SAML" }, 344: { state: "OPEN", labels: ["epic"] }, 1349: { state: "OPEN", labels: ["factory:blocked"] } };
  const comments = [];
  const bodies = [];
  const input = {
    config: { labels: LABELS, runtime: {} },
    repoConfig: { owner: "o", name: "r" },
    state,
    fetchIssue: async (_o, _r, n) => gh[n] || null,
    comment: async (_o, _r, n, body) => comments.push({ n, body }),
    editBody: async (_o, _r, n, body) => bodies.push({ n, body }),
    fetchForUpdate: async () => ({ body: "Spec.\n\nDepends on #1032, #344" }),
  };
  const res = await tendGroundwork(input);
  assert.deepEqual(res.acted.map((a) => [a.issue, a.action]).sort(), [[1032, "ask_owner"], [1349, "research_first"], [344, "drop_epic"]].sort());
  assert.deepEqual(items.get(1100).waitingOn, [1032], "the epic is no longer waited for; the real prerequisite still is");
  assert.equal(items.get(1100).stage, "waiting_dependency");
  assert.ok(comments.some((c) => c.n === 1100 && /is an epic/.test(c.body)));
  assert.ok(comments.some((c) => c.n === 1032 && /1 issue is waiting for this one[\s\S]*#1100/.test(c.body)));
  assert.deepEqual(items.get(1349).holdsUp, [1129]);

  // The owner is told once, not on every pass.
  const before = comments.length;
  await tendGroundwork(input);
  assert.equal(comments.length, before);

  // The research agent takes the blocked issue that holds others up before an older one that holds up nothing.
  const picked = selectUnblockCandidates({
    items: [
      { repo: REPO, issueNumber: 5, stage: "blocked", reason: "a", updatedAt: "2026-11-27T00:00:00Z" },
      { repo: REPO, issueNumber: 1349, stage: "blocked", reason: "b", updatedAt: "2026-11-28T00:00:00Z", holdsUp: [1129] },
    ],
    repoFull: REPO,
  });
  assert.deepEqual(picked.map((p) => p.issueNumber), [1349, 5]);
});
