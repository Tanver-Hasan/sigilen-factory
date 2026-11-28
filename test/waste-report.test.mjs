import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { listPapercuts } from "../src/papercuts.mjs";
import { detectWaste, recordWastePapercuts, wasteReport } from "../src/waste-report.mjs";

test("waste report: loops, full test suites, generated files and error storms from saved agent output; recurring ones become papercuts", () => {
  const loop = Array.from({ length: 5 }, () => '{"type":"tool_use","command":"pnpm --filter server exec vp test a.test.ts"}').join("\n");
  assert.deepEqual(detectWaste(loop), ["loop"]);
  assert.deepEqual(detectWaste('$ pnpm test\n'), ["full_test_suite"]);
  assert.deepEqual(detectWaste('$ pnpm --filter server test\n'), [], "a filtered test run is fine");
  assert.deepEqual(detectWaste("cat packages/api-docs/scripts/emit.bundle.mjs"), ["generated_files"]);
  assert.ok(detectWaste(Array.from({ length: 31 }, () => "Error: ENOENT").join("\n")).includes("error_storm"));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-waste-"));
  try {
    for (const issue of [11, 12, 13]) {
      fs.mkdirSync(path.join(dir, "agents", String(issue)), { recursive: true });
      fs.writeFileSync(path.join(dir, "agents", String(issue), `2026-11-28T10-00-00-000Z-implementer-cursor.log`), `exit: 0\n\n=== stdout (tail) ===\n$ pnpm test\n`);
    }
    const report = wasteReport({ days: 7, logDir: dir });
    assert.equal(report.runs, 3);
    assert.deepEqual(report.patterns.map((p) => [p.pattern, p.count, p.drivers]), [["full_test_suite", 3, { cursor: 3 }]]);
    const stateFile = path.join(dir, "state", "state.json");
    assert.equal(recordWastePapercuts(stateFile, report), 1);
    assert.match(listPapercuts(stateFile)[0].detail, /waste: full test suite in 3 agent runs/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
