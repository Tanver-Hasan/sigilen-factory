import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { formatReworkPlan, threatModelConsistencyDefects, verdictDefectScore } from "../src/orchestrator.mjs";

test("Gate B progress score: blockers weigh more than minors; failed criteria count", () => {
  const before = { defects: [{ severity: "major" }, { severity: "minor" }], criteria: [{ status: "FAIL" }, { status: "FAIL" }, { status: "PASS" }] };
  const after = { defects: [{ severity: "minor" }], criteria: [{ status: "FAIL" }, { status: "PASS" }, { status: "PASS" }] };
  assert.equal(verdictDefectScore(before), 5);
  assert.equal(verdictDefectScore(after), 2);
  assert.ok(verdictDefectScore(after) < verdictDefectScore(before), "fewer and less serious findings count as progress");
});

test("rework plan renders as instructions with root cause, every instance and tests", () => {
  const text = formatReworkPlan({ rootCause: "replica reads are a deny-list", instances: ["d1-read-policy.ts:88 - management bookmark"], approach: "allow-list display tables; primary otherwise", tests: ["first-unconstrained bookmark reads tenant_assurance_policy from the primary"], threatModel: "MT-27 mitigated only for what the tests prove" });
  for (const part of ["**Root cause:** replica reads are a deny-list", "- d1-read-policy.ts:88", "**Approach:** allow-list", "- first-unconstrained bookmark", "**Threat model:** MT-27"]) assert.ok(text.includes(part), part);
});

test("threat-model check (#1157): an entry the verifier says is not mitigated, marked mitigated with no gaps, becomes a finding", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-tm-"));
  try {
    fs.mkdirSync(path.join(dir, "architecture/threat-model"), { recursive: true });
    fs.writeFileSync(path.join(dir, "architecture/threat-model/threats.json"), JSON.stringify({ threats: [
      { id: "MT-27", status: "mitigated", gaps: [] },
      { id: "MT-28", status: "mitigated", gaps: ["account-side bookmarks"] },
      { id: "OA-35", status: "mitigated", gaps: [] },
    ] }));
    const verdict = { criteria: [{ criterion: "Threat model", status: "FAIL", evidence: "MT-27/MT-28 are status mitigated while a caller bookmark still selects a replica" }], defects: [] };
    const found = threatModelConsistencyDefects(dir, verdict);
    assert.deepEqual(found.map((d) => d.issue.split(" ")[0]), ["MT-27"], "MT-28 lists a gap; OA-35 is not cited");
    assert.equal(threatModelConsistencyDefects(path.join(dir, "missing"), verdict).length, 0, "no threat model, no findings");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("rework wiring: planned by a read-only high-tier reviewer, fixed on the high tier, one auto-retry when no decision is needed", () => {
  const src = fs.readFileSync(new URL("../src/orchestrator.mjs", import.meta.url), "utf8");
  assert.match(src, /role: "verifier",\s+tier: "high",\s+prompt: renderPrompt\("rework-planner"/);
  assert.match(src, /readOnly: true,\s+\}\)\.catch\(\(\) => null\);\s+lastReworkPlan =/);
  assert.match(src, /\/\/ The rework is judged by a high-tier verifier: fix it with the high tier too\.\s+tier: "high",/);
  assert.match(src, /lastReworkPlan\.needsOwnerDecision === false && !priorItem\.autoRetried/);
  assert.ok(fs.existsSync(new URL("../prompts/rework-planner.md", import.meta.url)));
});
