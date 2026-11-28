import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { categorizeFinding, checkFindings, readFindingStats, recordFindingStats } from "../src/finding-check.mjs";

test("Gate B finding check: invented paths are dropped (and can flip a FAIL to PASS); real findings stay; stats per category", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-find-"));
  try {
    fs.mkdirSync(path.join(dir, "packages/server/src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "packages/server/src/a.ts"), "line1\nline2\nline3\n");
    const criteria = [{ criterion: "works", status: "PASS" }];
    const invented = { severity: "blocker", file: "packages/server/src/does-not-exist.ts", line: 4, issue: "missing tenant scope" };
    const real = { severity: "major", file: "packages/server/src/a.ts", line: 2, issue: "wrong default" };
    const onlyInvented = checkFindings({ verdict: { verdict: "FAIL", summary: "bad", criteria, defects: [invented] }, worktreePath: dir, changedFiles: ["packages/server/src/a.ts"] });
    assert.equal(onlyInvented.dropped.length, 1);
    assert.equal(onlyInvented.flippedToPass, true, "the only serious finding cited a file that does not exist");
    assert.equal(onlyInvented.verdict.verdict, "PASS");
    assert.match(onlyInvented.verdict.summary, /dropped by the factory's finding check/);
    const mixed = checkFindings({ verdict: { verdict: "FAIL", summary: "", criteria, defects: [invented, real, { ...real, line: 400 }] }, worktreePath: dir, changedFiles: [] });
    assert.equal(mixed.flippedToPass, false, "a real serious finding keeps the FAIL");
    assert.equal(mixed.verdict.defects.length, 2);
    assert.match(mixed.verdict.defects[1].note, /past the end/);
    const deleted = checkFindings({ verdict: { verdict: "FAIL", summary: "", criteria, defects: [{ ...invented, file: "packages/server/src/removed.ts" }] }, worktreePath: dir, changedFiles: ["packages/server/src/removed.ts"] });
    assert.equal(deleted.dropped.length, 0, "a file the change deleted is still a valid place to cite");
    assert.equal(categorizeFinding(invented), "security");
    const stateFile = path.join(dir, "state", "state.json");
    recordFindingStats(stateFile, mixed.stats);
    recordFindingStats(stateFile, onlyInvented.stats);
    assert.deepEqual(readFindingStats(stateFile).security, { kept: 0, dropped: 2 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
