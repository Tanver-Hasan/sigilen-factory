import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { listReplayCandidates, recordReplayCandidate, summarizeTrajectory } from "../src/replay-candidates.mjs";

test("blocked runs become replay candidates with a trajectory summary (repeats, errors)", () => {
  const t = summarizeTrajectory(['{"type":"tool_use","command":"pnpm test src/a.test.ts"}', '{"type":"tool_use","command":"pnpm test src/a.test.ts"}', "AssertionError: expected 1", "$ git status"].join("\n"));
  assert.equal(t.mostRepeated.command, "pnpm test src/a.test.ts");
  assert.equal(t.mostRepeated.times, 2);
  assert.equal(t.errorLines, 1);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-replay-"));
  try {
    const stateFile = path.join(dir, "state.json");
    recordReplayCandidate(stateFile, { repo: "o/r", issue: 1129, blockKind: "gate_a", reason: "Gate A failed", trajectory: t });
    recordReplayCandidate(stateFile, { repo: "o/r", issue: 1129, blockKind: "gate_b", reason: "again" });
    recordReplayCandidate(stateFile, { repo: "o/other", issue: 5, blockKind: "gate_b", reason: "x" });
    const list = listReplayCandidates(stateFile, { repo: "o/r" });
    assert.equal(list.length, 1, "one entry per issue (latest wins)");
    assert.equal(list[0].blockKind, "gate_b");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
