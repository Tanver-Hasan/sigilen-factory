import assert from "node:assert/strict";
import test from "node:test";
import { acquireSandboxSlot, getSandboxConcurrencyStats } from "../src/drivers/sandbox.mjs";

test("acquireSandboxSlot hands a released slot to the queued waiter so a new caller cannot barge in", async () => {
  let holders = 0;
  let peak = 0;
  const hold = (release) => {
    holders += 1;
    peak = Math.max(peak, holders);
    return () => {
      holders -= 1;
      release();
    };
  };

  const first = hold(await acquireSandboxSlot(1));
  const queued = acquireSandboxSlot(1).then(hold);
  await Promise.resolve();
  first();
  const barger = acquireSandboxSlot(1).then(hold);

  const releaseQueued = await queued;
  assert.equal(peak, 1, "only one holder at a time with limit=1");
  releaseQueued();
  const releaseBarger = await barger;
  assert.equal(peak, 1);
  releaseBarger();
  assert.equal(getSandboxConcurrencyStats().active, 0);
});

test("releasing the same sandbox slot twice frees it only once", async () => {
  const release = await acquireSandboxSlot(1);
  release();
  release();
  assert.equal(getSandboxConcurrencyStats().active, 0);
  const a = await acquireSandboxSlot(2);
  const b = await acquireSandboxSlot(2);
  let thirdAcquired = false;
  const c = acquireSandboxSlot(2).then((rel) => {
    thirdAcquired = true;
    return rel;
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(thirdAcquired, false, "double release must not leak an extra slot");
  a();
  (await c)();
  b();
  assert.equal(getSandboxConcurrencyStats().active, 0);
});
