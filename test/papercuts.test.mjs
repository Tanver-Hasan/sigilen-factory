import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildInbox } from "../src/ops.mjs";
import { extractPapercuts, listPapercuts, recordPapercuts, resolvePapercut } from "../src/papercuts.mjs";

test("papercuts: reported problems with the factory are grouped, counted and shown in Needs you once they recur", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-papercut-"));
  const stateFile = path.join(dir, "state.json");
  try {
    const cuts = extractPapercuts({ papercuts: [{ kind: "missing_tool", detail: "pnpm 12 is not installed in the worker image", suggestion: "add corepack prepare pnpm@12" }, { kind: "weird", detail: "x" }, { detail: "" }] });
    assert.deepEqual(cuts.map((c) => c.kind), ["missing_tool", "other"], "unknown kinds become other; empty details dropped");
    recordPapercuts(stateFile, { repo: "o/r", issue: 1129, role: "implementer", driver: "cursor", papercuts: [cuts[0]] });
    assert.equal(buildInbox({ papercuts: listPapercuts(stateFile) }).entries.length, 0, "a single report is not shown yet");
    recordPapercuts(stateFile, { repo: "o/r", issue: 1155, role: "fixer", driver: "claude", papercuts: [{ ...cuts[0], detail: "pnpm 12 is not installed in the worker image" }] });
    const [group] = listPapercuts(stateFile);
    assert.equal(group.count, 2);
    assert.deepEqual(group.issues, [1129, 1155]);
    const entry = buildInbox({ papercuts: listPapercuts(stateFile) }).entries.find((e) => e.kind === "papercut");
    assert.match(entry.detail, /missing tool \(2x, 2 issue\(s\)\): pnpm 12 is not installed[\s\S]*Suggested fix: add corepack/);
    assert.equal(resolvePapercut(stateFile, group.id), true);
    assert.equal(buildInbox({ papercuts: listPapercuts(stateFile) }).entries.length, 0, "resolved papercuts leave Needs you");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
