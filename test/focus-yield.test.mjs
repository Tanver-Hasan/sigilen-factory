import assert from "node:assert/strict";
import test from "node:test";
import { shouldYieldToFocus } from "../src/focus.mjs";

const LABELS = { queued: "factory:queued", inProgress: "factory:in-progress", readyForReview: "factory:ready-for-review", blocked: "factory:blocked", needsApproval: "needs-owner-approval" };
const members = [
  { number: 1130, state: "OPEN", labels: ["factory:in-progress"] },
  { number: 1140, state: "OPEN", labels: ["factory:queued"] },
  { number: 1144, state: "OPEN", labels: ["factory:queued"] },
  { number: 1151, state: "OPEN", labels: ["needs-owner-approval"] },
  { number: 1160, state: "OPEN", labels: ["factory:queued", "horizon:later"] },
  { number: 1129, state: "CLOSED", labels: [] },
];
const base = { focusEpic: 1128, members, labels: LABELS, parkedLabels: ["horizon:later"], slots: { used: 3, max: 3 } };

test("in-flight work outside the focus epic gives its slot back when the epic has work waiting", () => {
  const v = shouldYieldToFocus({ ...base, issueNumber: 1041, item: { issueNumber: 1041, stage: "implementing" }, items: [], live: new Set([1130]) });
  assert.equal(v.yield, true);
  assert.deepEqual(v.waiting, [1140, 1144], "queued and free; the running, parked, closed and owner-held ones do not count");
});

test("it does not yield when it belongs to the focus, is needed by it, or nobody is waiting", () => {
  const items = [{ issueNumber: 1350, stage: "waiting_dependency", waitingOn: [1336] }];
  const m = [...members, { number: 1350, state: "OPEN", labels: ["factory:queued"] }];
  assert.equal(shouldYieldToFocus({ ...base, issueNumber: 1130, items: [] }).because, "in the focus epic");
  assert.equal(shouldYieldToFocus({ ...base, members: m, issueNumber: 1336, items }).because, "the focus epic waits for it");
  assert.equal(shouldYieldToFocus({ ...base, issueNumber: 1041, items: [], slots: { used: 2, max: 3 } }).because, "a slot is free");
  assert.equal(shouldYieldToFocus({ ...base, issueNumber: 1041, item: { prNumber: 9 }, items: [] }).because, "it already has a pull request");
  assert.equal(shouldYieldToFocus({ ...base, focusEpic: null, issueNumber: 1041 }).yield, false);
  // Everything in the epic is deferred, parked, running or waiting for the owner: nothing to yield to.
  const idle = shouldYieldToFocus({ ...base, issueNumber: 1041, items: [{ issueNumber: 1140, deferred: true }, { issueNumber: 1144, deferred: true }], live: new Set([1130]) });
  assert.deepEqual([idle.yield, idle.because], [false, "the focus epic has nothing waiting for a slot"]);
});

test("it yields once per focus: started again, it is allowed to finish", () => {
  const item = { issueNumber: 1041, stage: "implementing", yieldedToFocus: 1128 };
  assert.equal(shouldYieldToFocus({ ...base, issueNumber: 1041, item, items: [] }).because, "already yielded once for this focus");
  assert.equal(shouldYieldToFocus({ ...base, focusEpic: 2000, issueNumber: 1041, item, items: [] }).yield, true, "a new focus is a new reason");
});

test("ready groundwork outside the epic counts as focus work waiting", () => {
  const m = [{ number: 1350, state: "OPEN", labels: ["factory:queued"] }];
  const items = [
    { issueNumber: 1350, stage: "waiting_dependency", waitingOn: [1336] },
    { issueNumber: 1336, stage: "queued" },
  ];
  const v = shouldYieldToFocus({ ...base, members: m, issueNumber: 1041, items });
  assert.deepEqual([v.yield, v.waiting], [true, [1336]]);
});
