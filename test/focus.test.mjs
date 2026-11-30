import assert from "node:assert/strict";
import test from "node:test";
import { pickNextClaim } from "../src/orchestrator.mjs";

const issue = (number) => ({ number, title: `#${number}`, labels: ["factory:queued"] });
const EPIC = new Set([1129, 1130, 1155, 1350]);

test("a free slot goes to the epic in focus before started work of another epic", () => {
  // 1041 (Browser E2E, another epic) was started earlier; the focus epic has new work to start.
  const pick = pickNextClaim({ interrupted: [issue(1041)], eligible: [issue(1130)], epicNumbers: EPIC });
  assert.deepEqual([pick.issue.number, pick.resumed, pick.why], [1130, false, "next issue in the focus epic"]);
});

test("started work inside the focus epic is finished first", () => {
  const pick = pickNextClaim({ interrupted: [issue(1041), issue(1155)], eligible: [issue(1130)], epicNumbers: EPIC });
  assert.deepEqual([pick.issue.number, pick.resumed], [1155, true]);
});

test("started work outside the epic goes ahead when an issue of the epic is waiting for it", () => {
  const items = [
    { issueNumber: 1350, stage: "waiting_dependency", waitingOn: [1091] },
    { issueNumber: 1091, stage: "waiting_dependency", waitingOn: [1336] },
  ];
  const pick = pickNextClaim({ interrupted: [issue(1041), issue(1336)], eligible: [issue(1130)], epicNumbers: EPIC, items });
  assert.deepEqual([pick.issue.number, pick.why], [1336, "started work the focus epic is waiting for"], "found through two steps of waiting");
});

test("other started work runs only when the epic has nothing to start; a strict focus finishes it unless told not to", async () => {
  const { pickNextClaim: pick } = await import("../src/orchestrator.mjs");
  const saved = [process.env.FACTORY_FOCUS_STRICT, process.env.FACTORY_FOCUS_FINISH_STARTED];
  try {
    process.env.FACTORY_FOCUS_STRICT = "true";
    delete process.env.FACTORY_FOCUS_FINISH_STARTED;
    const finished = pick({ interrupted: [issue(1092)], eligible: [], epicNumbers: EPIC });
    assert.deepEqual([finished.issue?.number, finished.resumed], [1092, true], "work a restart interrupted is finished");
    // Approved but never worked on: new work, which a strict focus does not start outside the epic.
    const items = [{ issueNumber: 457, stage: "approved" }, { issueNumber: 392, stage: "approved", checkpointSha: "abc" }];
    assert.equal(pick({ interrupted: [issue(457)], eligible: [], epicNumbers: EPIC, items }).issue, null);
    assert.equal(pick({ interrupted: [issue(457), issue(392)], eligible: [], epicNumbers: EPIC, items }).issue?.number, 392);
    assert.equal(pick({ interrupted: [issue(1092)], eligible: [], epicNumbers: EPIC, items: [{ issueNumber: 1092, stage: "approved", rebuiltFromPr: 1505 }] }).issue?.number, 1092, "an approved issue that was rebuilt holds kept work");
    assert.equal(pick({ interrupted: [issue(457)], eligible: [], epicNumbers: EPIC, items, focusStrict: false }).issue?.number, 457, "without a strict focus it fills the slot");
    process.env.FACTORY_FOCUS_FINISH_STARTED = "false";
    assert.equal(pick({ interrupted: [issue(1092)], eligible: [], epicNumbers: EPIC }).issue, null);
  } finally {
    for (const [k, v] of [["FACTORY_FOCUS_STRICT", saved[0]], ["FACTORY_FOCUS_FINISH_STARTED", saved[1]]]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  const idle = pickNextClaim({ interrupted: [issue(1041)], eligible: [], epicNumbers: EPIC });
  assert.deepEqual([idle.issue.number, idle.resumed], [1041, true]);
  assert.match(idle.why, /focus epic has nothing to start/);

  const strict = pickNextClaim({ interrupted: [issue(1041)], eligible: [], epicNumbers: EPIC, strict: true });
  assert.equal(strict.issue, null);
  assert.match(strict.why, /focus is strict/);
  assert.deepEqual(pickNextClaim({ interrupted: [], eligible: [], epicNumbers: EPIC }), { issue: null, resumed: false, why: "nothing to start" });
});

test("groundwork outside the epic that nobody has started is claimed for it", async () => {
  const { loadOutsideGroundwork, neededByEpic } = await import("../src/orchestrator.mjs");
  const items = [
    { issueNumber: 1350, stage: "waiting_dependency", waitingOn: [1336] },
    { issueNumber: 1140, stage: "waiting_dependency", waitingOn: [1317] },
    { issueNumber: 1091, stage: "waiting_dependency", waitingOn: [1336] }, // another epic also waits for 1336
    { issueNumber: 1336, stage: "queued" },
    { issueNumber: 1317, stage: "queued" },
  ];
  const epic = new Set([1140, 1350, 1130]);
  assert.deepEqual([...neededByEpic(epic, items)].sort(), [1317, 1336]);
  const gh = {
    1336: { number: 1336, state: "OPEN", labels: ["factory:queued"], title: "Config-side organization records" },
    1317: { number: 1317, state: "OPEN", labels: ["factory:queued", "needs-owner-approval"] },
  };
  const found = await loadOutsideGroundwork({
    config: { labels: { queued: "factory:queued", blocked: "factory:blocked", needsApproval: "needs-owner-approval", inProgress: "factory:in-progress" } },
    repoConfig: { owner: "o", name: "r" },
    epicNumbers: epic,
    items,
    fetchIssue: async (_o, _r, n) => gh[n] || null,
  });
  assert.deepEqual(found.map((i) => i.number), [1336], "ready groundwork is offered; one that waits for the owner is not");

  const pick = pickNextClaim({ interrupted: [issue(1041)], eligible: [issue(1130)], groundworkEligible: found, epicNumbers: epic, items });
  assert.deepEqual([pick.issue.number, pick.why], [1336, "work the focus epic is waiting for"], "before new work in the epic, and before another epic's started work");
});

test("a CLI with no record keeps the place the scheduler gave it; CLIs with a record trade places among themselves", async () => {
  const { rankDriversByEvidence } = await import("../src/evals.mjs");
  const run = (driver, outcome) => ({ outcome, tier: "standard", roles: { implementer: { driver } } });
  const attempts = [
    ...Array.from({ length: 6 }, () => run("claude", "merged")),
    ...Array.from({ length: 6 }, () => run("cursor", "blocked")),
  ];
  // Devin was assigned the slot and has never run: it stays first.
  assert.deepEqual(rankDriversByEvidence(attempts, { candidates: ["devin", "claude", "cursor"], tier: "standard" }), ["devin", "claude", "cursor"]);
  // Between the two with a record, the better one moves ahead; the untried one keeps its position.
  assert.deepEqual(rankDriversByEvidence(attempts, { candidates: ["cursor", "devin", "claude"], tier: "standard" }), ["claude", "devin", "cursor"]);
  assert.deepEqual(rankDriversByEvidence([], { candidates: ["devin", "claude"], tier: "standard" }), ["devin", "claude"]);
});
