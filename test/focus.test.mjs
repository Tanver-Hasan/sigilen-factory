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

test("other started work runs only when the epic has nothing to start, and never when the focus is strict", () => {
  const idle = pickNextClaim({ interrupted: [issue(1041)], eligible: [], epicNumbers: EPIC });
  assert.deepEqual([idle.issue.number, idle.resumed], [1041, true]);
  assert.match(idle.why, /focus epic has nothing to start/);

  const strict = pickNextClaim({ interrupted: [issue(1041)], eligible: [], epicNumbers: EPIC, strict: true });
  assert.equal(strict.issue, null);
  assert.match(strict.why, /focus is strict/);
  assert.deepEqual(pickNextClaim({ interrupted: [], eligible: [], epicNumbers: EPIC }), { issue: null, resumed: false, why: "nothing to start" });
});
