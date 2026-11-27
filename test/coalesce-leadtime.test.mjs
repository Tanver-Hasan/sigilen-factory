import assert from "node:assert/strict";
import test from "node:test";
import { createCoalescingRunner } from "../src/coalesce.mjs";
import { computeLeadTimeStats } from "../src/lead-time.mjs";
import { raceAttempts } from "../src/race.mjs";

test("createCoalescingRunner folds bursts into one run and one follow-up, never overlapping", async () => {
  let active = 0;
  let maxActive = 0;
  const runs = [];
  const runner = createCoalescingRunner({
    debounceMs: 5,
    run: async (reasons) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      runs.push(reasons);
      await new Promise((r) => setTimeout(r, 30));
      active -= 1;
    },
  });
  runner.request("a");
  runner.request("b");
  await new Promise((r) => setTimeout(r, 15));
  runner.request("c");
  runner.request("d");
  await new Promise((r) => setTimeout(r, 120));
  assert.deepEqual(runs, [["a", "b"], ["c", "d"]]);
  assert.equal(maxActive, 1);
});

test("computeLeadTimeStats reports p50/p90 per stage and waits for parallel CI + review", () => {
  const t = (min) => new Date(Date.UTC(2026, 10, 27, 10, min)).toISOString();
  const items = [
    { timeline: { claimedAt: t(0), implementedAt: t(10), prReadyAt: t(20), ciGreenAt: t(30), reviewClearAt: t(25), mergedAt: t(32), deployedAt: t(40) } },
    { timeline: { claimedAt: t(0), implementedAt: t(20) } },
  ];
  const byStage = Object.fromEntries(computeLeadTimeStats(items).map((s) => [s.stage, s]));
  assert.equal(byStage.implement.count, 2);
  assert.equal(byStage.implement.p50Ms, 10 * 60_000);
  assert.equal(byStage.implement.p90Ms, 20 * 60_000);
  assert.equal(byStage.merge.p50Ms, 2 * 60_000, "merge starts after the later of CI and review");
  assert.equal(byStage.total.p50Ms, 40 * 60_000);
  assert.equal(byStage.gate_a.count, 0);
});

test("raceAttempts settles on the first winner and aborts the rest", async () => {
  const aborted = [];
  const slow = (signal) =>
    new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ ok: true, who: "slow" }), 200);
      signal.addEventListener("abort", () => {
        clearTimeout(timer);
        aborted.push("slow");
        resolve({ ok: false, who: "slow", aborted: true });
      });
    });
  const fast = async () => ({ ok: true, who: "fast" });
  const { winner } = await raceAttempts([slow, fast], (r) => r.ok);
  assert.equal(winner.who, "fast");
  assert.deepEqual(aborted, ["slow"]);

  const none = await raceAttempts([async () => ({ ok: false }), async () => ({ ok: false })], (r) => r.ok);
  assert.equal(none.winner, null);
  assert.equal(none.results.length, 2);
});
