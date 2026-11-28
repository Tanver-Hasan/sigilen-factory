import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { StateStore } from "../src/state.mjs";
import { findStuckItems, stageLimits } from "../src/stuck.mjs";

test("stuck stages: timed from the last stage change; stages waiting on a person are never timed", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-stuck-"));
  const state = new StateStore(path.join(dir, "state.json"));
  try {
    state.upsertItem("o/r", 1, { repo: "o/r", issueNumber: 1, stage: "gate_b" });
    state.upsertItem("o/r", 2, { repo: "o/r", issueNumber: 2, stage: "implementing" });
    state.upsertItem("o/r", 3, { repo: "o/r", issueNumber: 3, stage: "ready_for_review" });
    const in50 = Date.now() + 50 * 60_000;
    assert.deepEqual(findStuckItems(state, { now: in50 }).map((s) => [s.item.issueNumber, s.stage]), [[1, "gate_b"]], "Gate B past 45 min; implementing still within 120");
    assert.deepEqual(findStuckItems(state, { now: Date.now() + 10 * 3_600_000 }).map((s) => s.item.issueNumber).sort(), [1, 2], "ready_for_review waits on a person");
    assert.equal(stageLimits({ FACTORY_STAGE_LIMITS: '{"gate_b":90}' }).gate_b, 90);
    assert.equal(stageLimits({ FACTORY_STAGE_LIMITS: "not json" }).gate_b, 45);
  } finally {
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
