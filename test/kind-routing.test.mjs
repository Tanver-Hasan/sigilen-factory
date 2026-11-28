import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { bestImplementerForPackages } from "../src/evals.mjs";
import { StateStore } from "../src/state.mjs";

test("per-kind routing: the CLI with the best record on the issue's packages is preferred, only with evidence", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-kind-"));
  const state = new StateStore(path.join(dir, "state.json"));
  try {
    assert.equal(bestImplementerForPackages(state, "o/r", ["vault"], ["claude", "cursor"], "claude"), null, "no evidence yet");
    const add = (i, driver, outcome, pkgs, firstPass) =>
      state.db.prepare("INSERT INTO eval_attempts (id, repo, issue_number, started_at, updated_at, outcome, data) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
        `a${i}`, "o/r", i, `2026-11-${String(10 + (i % 15)).padStart(2, "0")}T00:00:00Z`, "x", outcome,
        JSON.stringify({ packages: pkgs, roles: { implementer: { driver } }, gateARetries: firstPass ? 0 : 2, gateBCycles: firstPass ? 1 : 3 })
      );
    for (let i = 0; i < 5; i++) add(i, "claude", i < 1 ? "merged" : "blocked", ["vault"], false);
    for (let i = 5; i < 10; i++) add(i, "cursor", "merged", ["vault"], true);
    for (let i = 10; i < 16; i++) add(i, "claude", "merged", ["dashboard"], true);
    assert.equal(bestImplementerForPackages(state, "o/r", ["vault"], ["claude", "cursor"], "claude"), "cursor");
    assert.equal(bestImplementerForPackages(state, "o/r", ["vault"], ["claude", "cursor"], "cursor"), null, "already the best");
    assert.equal(bestImplementerForPackages(state, "o/r", ["dashboard"], ["claude", "cursor"], "claude"), null, "only one CLI has evidence there");
    assert.equal(bestImplementerForPackages(state, "o/r", [], ["claude", "cursor"], "claude"), null);
  } finally {
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
