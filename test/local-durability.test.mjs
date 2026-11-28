import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { readJsonFile, writeFileAtomic, writeJsonAtomic } from "../src/atomic-file.mjs";
import { LessonsAndEvalsStore } from "../src/lessons.mjs";
import { listPapercuts, recordPapercuts } from "../src/papercuts.mjs";
import { isOn, setSwitch } from "../src/switches.mjs";

const tmpDir = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `vf-${name}-`));

test("state files are replaced in one step: no partial file, no temporary file left behind", () => {
  const dir = tmpDir("atomic");
  try {
    const file = path.join(dir, "nested", "data.json");
    writeJsonAtomic(file, { a: 1 });
    writeJsonAtomic(file, { a: 2, list: [1, 2, 3] });
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { a: 2, list: [1, 2, 3] });
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ["data.json"]);
    // A failed write leaves the previous content and no temporary file.
    assert.throws(() => writeFileAtomic(file, /** @type {any} */ (12345)));
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { a: 2, list: [1, 2, 3] });
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ["data.json"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("an unreadable state file is kept for recovery instead of being silently replaced", () => {
  const dir = tmpDir("corrupt");
  try {
    const file = path.join(dir, "papercuts.json");
    assert.deepEqual(readJsonFile(path.join(dir, "missing.json"), { none: true }), { none: true });
    fs.writeFileSync(file, '{"groups": {"x": {"id": "x", "count": 4'); // cut off mid-write by a crash
    assert.deepEqual(listPapercuts(path.join(dir, "state.json")), []);
    recordPapercuts(path.join(dir, "state.json"), { issue: 1, papercuts: [{ kind: "broken_command", detail: "vp lint exits 0 on failure", suggestion: "" }] });
    assert.equal(listPapercuts(path.join(dir, "state.json")).length, 1);
    const kept = fs.readdirSync(dir).filter((f) => f.startsWith("papercuts.json.corrupt-"));
    assert.ok(kept.length >= 1, "the damaged file is preserved");
    assert.match(fs.readFileSync(path.join(dir, kept[0]), "utf8"), /"count": 4/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the claims switch survives a rewrite (a drain is not undone by a damaged file)", () => {
  const dir = tmpDir("switch");
  try {
    const stateFile = path.join(dir, "state.json");
    setSwitch(stateFile, "claims", false);
    setSwitch(stateFile, "triage", false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "switches.json"), "utf8")).claims, false);
    assert.equal(isOn(stateFile, "claims"), false);
    assert.deepEqual(fs.readdirSync(dir), ["switches.json"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("lessons and eval records written by one pipeline are not dropped by another holding an older copy", () => {
  const dir = tmpDir("lessons");
  try {
    const file = path.join(dir, "lessons.json");
    // Two issue pipelines start and each keeps its own store for hours.
    const first = new LessonsAndEvalsStore(file);
    const second = new LessonsAndEvalsStore(file);
    first.addLesson("o/r", { source: "gate-b", rule: "Scope every tenant query by tenant id in the storage layer", issueNumber: 1 });
    first.recordEvalRun({ repo: "o/r", issueNumber: 1, outcome: "shipped", driver: "claude" });
    second.addLesson("o/r", { source: "ci", rule: "Regenerate the migrations bundle after adding a migration file", issueNumber: 2 });
    second.recordEvalRun({ repo: "o/r", issueNumber: 2, outcome: "blocked", driver: "cursor" });
    first.addLesson("o/r", { source: "review", rule: "Compare secrets with a constant-time comparison helper", issueNumber: 1 });

    const fresh = new LessonsAndEvalsStore(file);
    assert.equal(fresh.listLessons("o/r").length, 3, "every lesson is kept");
    assert.deepEqual(fresh.data.evals.map((e) => e.issueNumber), [1, 2], "every eval record is kept");
    assert.deepEqual(fs.readdirSync(dir), ["lessons.json"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
