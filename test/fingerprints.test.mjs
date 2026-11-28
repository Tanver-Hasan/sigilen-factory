import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { failureSummary, fingerprint, recordFailure, shouldStop } from "../src/fingerprints.mjs";
import { StateStore } from "../src/state.mjs";

test("the same failure is recognised across attempts, and the loop stops on the second time", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-fp-"));
  const state = new StateStore(path.join(dir, "state.json"));
  try {
    assert.equal(fingerprint({ stage: "pr_pilot", check: "ci", text: "kv-read-cache.test.ts:142 failed (run 46052990457)" }), fingerprint({ stage: "pr_pilot", check: "ci", text: "kv-read-cache.test.ts:157 failed (run 46052990999)" }));
    const first = recordFailure(state, "o/r", 1258, { stage: "pr_pilot", check: "ci", text: "kv-read-cache.test.ts:142 failed" });
    assert.equal(shouldStop(first), false);
    const second = recordFailure(state, "o/r", 1258, { stage: "pr_pilot", check: "ci", text: "kv-read-cache.test.ts:150 failed" });
    assert.equal(second.repeats, 2);
    assert.equal(shouldStop(second), true, "the second identical failure stops the loop");
    assert.match(failureSummary(state.getItem("o/r", 1258)), /2× pr_pilot \(ci\): kv-read-cache/);
    for (let i = 0; i < 6; i++) recordFailure(state, "o/r", 7, { stage: "gate_a", check: `c${i}`, text: `different ${String.fromCharCode(97 + i)}` });
    assert.equal(shouldStop(recordFailure(state, "o/r", 7, { stage: "gate_b", text: "other" })), false, "7 different failures: still within budget");
    assert.equal(shouldStop(recordFailure(state, "o/r", 7, { stage: "gate_b", text: "another" })), true, "8 failures: budget used");
  } finally {
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
