import assert from "node:assert/strict";
import test from "node:test";
import { acquireSandboxSlot, getSandboxConcurrencyStats } from "../src/drivers/sandbox.mjs";
import { drainLoad, usedBuildSlots } from "../src/drivers/stream-tracker.mjs";
import { interruptedImplementerSession } from "../src/orchestrator.mjs";

test("build slots count live coding pipelines, not only the server's run list", () => {
  const pipelines = [
    { repo: "o/r", issueNumber: 1, phase: "implementing" },
    { repo: "o/r", issueNumber: 2, phase: "gate_a" },
    { repo: "o/r", issueNumber: 3, phase: "pr_review" },
    { repo: "o/r", issueNumber: 4, phase: "monitoring_deploy" },
    { repo: "o/r", issueNumber: 5, phase: "pr_gate_b" },
  ];
  // One pass running two issues is one entry in the run list: the pipelines give the real number.
  assert.equal(usedBuildSlots({ activeRuns: 1, pipelines }), 2);
  // After a restart the run list is empty while the engine has resumed two steps.
  assert.equal(usedBuildSlots({ activeRuns: 0, pipelines }), 2);
  assert.equal(usedBuildSlots({ activeRuns: 3, pipelines }), 3);
  assert.equal(usedBuildSlots(), 0);

  // PR Pilot re-runs the gates on a pull request's card: its phase reads "gate_a", its issue is at the PR stage.
  const stageOf = (p) => ({ 1: "implementing", 2: "pr_open" })[p.issueNumber];
  assert.equal(usedBuildSlots({ pipelines, stageOf }), 1, "a card whose issue already has a pull request holds no build slot");
  assert.equal(usedBuildSlots({ pipelines: [{ issueNumber: 9, phase: "gate_b" }], stageOf: () => "blocked" }), 0, "a blocked issue's leftover card holds no slot");
});

test("a redeploy waits for everything it would cut off", () => {
  assert.equal(drainLoad({ activeRuns: 0, pipelines: [], workers: 0, containers: 0 }), 0);
  assert.equal(drainLoad({ activeRuns: 0, pipelines: [{ phase: "pr_review" }], workers: 1 }), 1, "an agent fixing a pull request is running work");
  assert.equal(drainLoad({ activeRuns: 0, pipelines: [], containers: 2 }), 2, "check containers are running work");
  assert.equal(drainLoad({ activeRuns: 1, pipelines: [{ phase: "implementing" }, { phase: "gate_a" }] }), 2);
});

test("a queued wait for a container slot can be abandoned without taking or leaking a slot", async () => {
  const before = getSandboxConcurrencyStats().active;
  const first = await acquireSandboxSlot(before + 1);
  assert.equal(getSandboxConcurrencyStats().active, before + 1);

  const controller = new AbortController();
  const queued = acquireSandboxSlot(before + 1, controller.signal);
  assert.equal(getSandboxConcurrencyStats().queued, 1);
  controller.abort();
  const releaseNothing = await queued;
  assert.equal(getSandboxConcurrencyStats().queued, 0, "it left the queue");
  releaseNothing();
  assert.equal(getSandboxConcurrencyStats().active, before + 1, "releasing a slot that was never held changes nothing");

  // A waiter that is not aborted still gets the slot when it is released.
  const waiting = acquireSandboxSlot(before + 1);
  first();
  const second = await waiting;
  assert.equal(getSandboxConcurrencyStats().active, before + 1);
  second();
  assert.equal(getSandboxConcurrencyStats().active, before);
});

test("an implementer cut off by a restart continues in its session; a finished or old one does not", () => {
  const now = Date.parse("2026-11-29T01:00:00Z");
  const session = { id: "s-1", driver: "claude", at: "2026-11-29T00:20:00Z" };
  assert.deepEqual(interruptedImplementerSession({ implSession: session }, now), { id: "s-1", at: session.at });
  assert.equal(interruptedImplementerSession({ implSession: session, implCompleted: true }, now), null, "the implementer finished");
  assert.equal(interruptedImplementerSession({ implSession: { ...session, at: "2026-11-27T00:00:00Z" } }, now), null, "too old to continue");
  assert.equal(interruptedImplementerSession({ implSession: { ...session, driver: "cursor" } }, now), null, "only Claude sessions can be resumed");
  assert.equal(interruptedImplementerSession({ implSession: null }, now), null);
  assert.equal(interruptedImplementerSession(null, now), null);
});
