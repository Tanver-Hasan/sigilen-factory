import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CRITERIA_FILE, PROGRESS_FILE, criteriaFromBrief, criteriaGap, criteriaPromptBlock, materializeCriteria, mergeStatuses, readBackCriteria } from "../src/criteria.mjs";

test("criteria status: from the brief, statuses kept across sessions, text immutable, never committed, gap before Gate B", async () => {
  assert.deepEqual(criteriaFromBrief({ criteriaList: ["Tenant A cannot list B's users", "Returns 404 for another tenant"] }).map((c) => c.id), ["C1", "C2"]);
  const fromMd = criteriaFromBrief({ markdown: "## Brief\n\n### Definition of done\n- [ ] Rejects expired tokens\n- [x] Logs the request id\n\n### Tests to write\n- [ ] not a criterion\n" });
  assert.deepEqual(fromMd.map((c) => c.text), ["Rejects expired tokens", "Logs the request id"]);
  const base = criteriaFromBrief({ criteriaList: ["A works", "B works"] });
  const merged = mergeStatuses(base, [{ id: "C1", text: "A works", status: "passing", evidence: "test a.test.ts" }, { id: "C2", text: "B used to say this", status: "passing", evidence: "x" }]);
  assert.deepEqual(merged.map((c) => c.status), ["passing", "pending"], "a changed criterion starts over");

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-criteria-"));
  const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: dir, stdio: "pipe" }).toString().trim();
  try {
    git("init", "-q", "-b", "main");
    fs.writeFileSync(path.join(dir, "a.ts"), "export {};\n");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    assert.equal(await materializeCriteria({ worktreePath: dir, criteria: merged, progress: "# Progress\n\nSession 1: started.\n" }), true);
    assert.equal(git("status", "--porcelain"), "", ".factory/ is excluded from commits");
    // The agent flips C2 with evidence, rewrites C1's text, and adds a criterion of its own.
    const edited = JSON.parse(fs.readFileSync(path.join(dir, CRITERIA_FILE), "utf8"));
    edited.criteria[0].text = "A sort of works";
    edited.criteria[1].status = "passing";
    edited.criteria[1].evidence = "pnpm test b.test.ts: 3 passed";
    edited.criteria.push({ id: "C9", text: "Invented", status: "passing", evidence: "trust me" });
    fs.writeFileSync(path.join(dir, CRITERIA_FILE), JSON.stringify(edited));
    fs.appendFileSync(path.join(dir, PROGRESS_FILE), "Session 1: B done, A next.\n");
    const back = readBackCriteria({ worktreePath: dir, criteria: merged });
    assert.equal(back.tampered, true);
    assert.deepEqual(back.criteria.map((c) => [c.id, c.text, c.status]), [["C1", "A works", "passing"], ["C2", "B works", "passing"]], "text is restored; the invented criterion is ignored");
    assert.match(back.progress, /B done, A next/);
    assert.deepEqual(criteriaGap(back.criteria).map((c) => c.id), []);
    assert.deepEqual(criteriaGap([{ id: "C1", status: "passing", evidence: "" }, { id: "C2", status: "failing", evidence: "x" }]).map((c) => c.id), ["C1", "C2"]);
    assert.match(criteriaPromptBlock(back.criteria, "pnpm --filter server test"), /Start: read `\.factory\/criteria\.json`[\s\S]*run `pnpm --filter server test`[\s\S]*Never edit, add or remove criterion text[\s\S]*- C2 \[passing\] B works \(evidence: pnpm test/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Gate B does not start while a criterion lacks passing evidence; statuses are read back into state", async () => {
  const { criteriaGateFor } = await import("../src/gates.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-cgate-"));
  const items = new Map([["o/r#7", { taskBrief: { criteriaList: ["A works", "B works"] } }]]);
  const state = { getItem: (r, n) => items.get(`${r}#${n}`), upsertItem: (r, n, p) => items.set(`${r}#${n}`, { ...(items.get(`${r}#${n}`) || {}), ...p }) };
  const args = { worktreePath: dir, repoConfig: { owner: "o", name: "r" }, issue: { number: 7 }, state };
  try {
    assert.equal(criteriaGateFor(args), null, "no criteria file: Gate B runs as before");
    fs.mkdirSync(path.join(dir, ".factory"));
    fs.writeFileSync(path.join(dir, CRITERIA_FILE), JSON.stringify({ criteria: [{ id: "C1", text: "A works", status: "passing", evidence: "a.test.ts passed" }, { id: "C2", text: "B works", status: "pending", evidence: "" }] }));
    const gate = criteriaGateFor(args);
    assert.equal(gate.passed, false);
    assert.equal(gate.driver, "criteria-gate");
    assert.match(gate.verdict.defects[0].description, /C2 "B works" is pending with no evidence/);
    assert.equal(items.get("o/r#7").criteriaStatus[0].status, "passing", "statuses are kept in state");
    fs.writeFileSync(path.join(dir, CRITERIA_FILE), JSON.stringify({ criteria: [{ id: "C1", text: "A works", status: "passing", evidence: "a.test.ts passed" }, { id: "C2", text: "B works", status: "passing", evidence: "b.test.ts passed" }] }));
    assert.equal(criteriaGateFor(args), null, "all passing with evidence: Gate B runs");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Gate B's prompt carries the calibration, the agreed plan and the implementer's criterion claims to verify", async () => {
  const { criteriaStatusSection } = await import("../src/gates.mjs");
  const state = { getItem: () => ({ sprintContract: { markdown: "C1: add scoped query; verify with tenant-isolation.test.ts" }, criteriaStatus: [{ id: "C1", text: "Tenant A cannot list B", status: "passing", evidence: "tenant-isolation.test.ts" }] }) };
  const section = criteriaStatusSection({ repoConfig: { owner: "o", name: "r" }, issue: { number: 1 }, state });
  assert.match(section, /### Agreed plan \(sprint contract\)\nC1: add scoped query/);
  assert.match(section, /- C1 \[passing\] Tenant A cannot list B \(claimed evidence: tenant-isolation\.test\.ts\)/);
  const prompt = fs.readFileSync(new URL("../prompts/verifier.md", import.meta.url), "utf8");
  assert.match(prompt, /## Calibration \(how strict to be\)\n\n\{\{CRITERIA_STATUS\}\}[\s\S]*Assume the change is incomplete[\s\S]*Hard thresholds[\s\S]*Examples of calibrated verdicts/);
});
