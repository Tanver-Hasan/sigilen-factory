import assert from "node:assert/strict";
import test from "node:test";
import { selectDistributedDrivers } from "../src/drivers/index.mjs";
import { blockOf, isFactoryBlock, summarizeAttempts } from "../src/evals.mjs";
import { ciOnlyCancelled } from "../src/shepherd.mjs";

const config = { runtime: { implementerDriver: "claude", implementerFailover: "cursor" } };
const state = { data: { driverHealth: { claude: { status: "healthy" }, cursor: { status: "healthy" } } }, isDriverCoolingDown: () => false };
const primary = (evalScorecards) => selectDistributedDrivers({ config, state, count: 1, evalScorecards, activeDriverCounts: {} }).assignments[0];

test("a CLI with no record keeps its configured place: it does not lose to a CLI that has runs", () => {
  // Live case: the configured primary (Claude) never ran because Cursor, with any record at all, won every tie.
  assert.equal(primary([{ driver: "cursor", runs: 6, shipRatePct: 50, firstPassRatePct: 30 }]).primary, "claude");
  assert.equal(primary(null).primary, "claude");
});

test("quality floor: a CLI that rarely ships is not primary while another healthy CLI is available", () => {
  const weak = [{ driver: "cursor", model: "grok", runs: 38, shipped: 2, shipRatePct: 5.3, firstPassRatePct: 0 }];
  const a = primary(weak);
  assert.equal(a.primary, "claude");
  assert.ok(a.failover.split(",").includes("cursor"), "it stays as failover");
  // Even when it is the configured primary and the only one with a record.
  const swapped = selectDistributedDrivers({ config: { runtime: { implementerDriver: "cursor", implementerFailover: "claude" } }, state, count: 1, evalScorecards: weak, activeDriverCounts: {} }).assignments[0];
  assert.equal(swapped.primary, "claude");
  // With no other healthy CLI it is still used.
  const alone = { data: { driverHealth: { claude: { status: "rate_limited" }, cursor: { status: "healthy" } } }, isDriverCoolingDown: (d) => d === "claude" };
  assert.equal(selectDistributedDrivers({ config, state: alone, count: 1, evalScorecards: weak, activeDriverCounts: {} }).assignments[0]?.primary, "cursor");
});

test("two CLIs with records: the better record still breaks the tie", () => {
  const cards = [
    { driver: "claude", runs: 6, shipRatePct: 40, firstPassRatePct: 20 },
    { driver: "cursor", runs: 6, shipRatePct: 60, firstPassRatePct: 40 },
  ];
  assert.equal(primary(cards).primary, "cursor");
});

test("a CI run that was only cancelled is recognised (it is re-run, not sent to a person)", () => {
  assert.equal(ciOnlyCancelled(["Verify / Checks: CANCELLED"]), true);
  assert.equal(ciOnlyCancelled(["Verify / Checks: CANCELLED", "Lint: cancelled"]), true);
  assert.equal(ciOnlyCancelled(["Verify / Checks: CANCELLED", "Unit tests: FAILURE"]), false, "a real failure is diagnosed as before");
  assert.equal(ciOnlyCancelled([]), false);
});

test("blocks recorded before classification existed are classified from their reason", () => {
  const attempts = [
    { outcome: "blocked", blockedReason: "The implementer was stopped because the same tool call kept repeating" },
    { outcome: "blocked", blockedReason: "Gate A failed (affected-test) after 3 fix retries" },
    { outcome: "blocked", blockedReason: "Independent Verifier rejected after 2 cycles" },
    { outcome: "blocked", blockClass: "code", blockKind: "wiring", blockedReason: "anything" },
    { outcome: "blocked" },
  ];
  assert.deepEqual(blockOf(attempts[0]), { blockClass: "factory", blockKind: "loop" });
  assert.equal(isFactoryBlock(attempts[0]), true);
  assert.equal(isFactoryBlock(attempts[1]), false);
  const s = summarizeAttempts(attempts);
  assert.deepEqual(s.blockedByKind, { loop: 1, gate_a: 1, gate_b: 1, wiring: 1, unrecorded: 1 });
  assert.deepEqual(s.blockedByClass, { factory: 1, code: 3, unrecorded: 1 });
});
