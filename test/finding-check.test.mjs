import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { categorizeFinding, checkFindings, readFindingStats, recordFindingStats } from "../src/finding-check.mjs";

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-find-"));
  fs.mkdirSync(path.join(dir, "packages/server/src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "packages/server/src/a.ts"), "line1\nline2\nline3\n");
  return dir;
}
const criteria = [{ criterion: "works", status: "PASS" }];

test("Gate B finding check: invented paths are dropped (and can flip a FAIL to PASS); real findings stay; stats per category", () => {
  const dir = setup();
  try {
    const invented = { severity: "blocker", file: "packages/server/src/does-not-exist.ts", line: 4, issue: "wrong default value for the page size" };
    const real = { severity: "major", file: "packages/server/src/a.ts", line: 2, issue: "wrong default" };
    assert.equal(categorizeFinding(invented), "correctness");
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
    const stateFile = path.join(dir, "state", "state.json");
    recordFindingStats(stateFile, mixed.stats);
    recordFindingStats(stateFile, onlyInvented.stats);
    assert.deepEqual(readFindingStats(stateFile).correctness, { kept: 2, dropped: 2 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Gate B finding check fails closed: a security finding, or one about a file that should exist, is never dropped", () => {
  const dir = setup();
  try {
    const security = { severity: "blocker", file: "packages/server/src/not-here.ts", line: 4, issue: "the query is not scoped by tenant" };
    assert.equal(categorizeFinding(security), "security");
    const sec = checkFindings({ verdict: { verdict: "FAIL", summary: "", criteria, defects: [security] }, worktreePath: dir, changedFiles: [] });
    assert.equal(sec.dropped.length, 0);
    assert.equal(sec.flippedToPass, false);
    assert.equal(sec.verdict.verdict, "FAIL", "a security blocker with a wrong path still blocks");

    // The reviewer's point is that the file is not there: the path is expected to be absent.
    const noTest = { severity: "major", file: "packages/server/src/a.test.ts", issue: "No regression test was added for the new default" };
    const absent = { severity: "blocker", file: "packages/server/src/handler.ts", issue: "The handler the criteria ask for does not exist" };
    const missing = checkFindings({ verdict: { verdict: "FAIL", summary: "", criteria, defects: [noTest, absent] }, worktreePath: dir, changedFiles: [] });
    assert.equal(missing.dropped.length, 0);
    assert.equal(missing.verdict.verdict, "FAIL");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
