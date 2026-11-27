import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  applyPostMergeSignals, beginAttempt, listAttempts, listTranscripts, rankDriversByEvidence, readTranscript,
  recordAgentRun, redactSecrets, saveTranscript, setOutcome, summarizeAttempts, updateAttempt, wilson,
} from "../src/evals.mjs";
import { StateStore } from "../src/state.mjs";

function store() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-evals-"));
  return { dir, state: new StateStore(path.join(dir, "state.json")), done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test("one attempt per issue is updated through its lifecycle instead of logging duplicate rows", () => {
  const s = store();
  try {
    beginAttempt(s.state, "o/r", 1, { tier: "standard" });
    recordAgentRun(s.state, "o/r", 1, { role: "implementer", driver: "claude", model: "opus", ok: true, usage: { turns: 7, costUsd: 0.5, cacheReadTokens: 1000 } });
    recordAgentRun(s.state, "o/r", 1, { role: "fixer", driver: "cursor", ok: true });
    setOutcome(s.state, "o/r", 1, "pr_open", { prNumber: 9 });
    beginAttempt(s.state, "o/r", 1); // resumed, not duplicated
    setOutcome(s.state, "o/r", 1, "merged", { mergedAt: new Date().toISOString() });
    setOutcome(s.state, "o/r", 1, "deployed");
    const attempts = listAttempts(s.state, { repo: "o/r" });
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].roles.implementer.driver, "claude", "credit goes to the implementer, not the last fixer");
    assert.equal(attempts[0].roles.fixers[0].driver, "cursor");
    assert.equal(attempts[0].usage.turns, 7);
    const summary = summarizeAttempts(attempts);
    assert.equal(summary.totalRuns, 1);
    assert.equal(summary.shipped, 1);
    beginAttempt(s.state, "o/r", 1); // a new attempt after a terminal outcome
    assert.equal(listAttempts(s.state, { repo: "o/r" }).length, 2);
  } finally {
    s.state.close();
    s.done();
  }
});

test("Wilson intervals stay honest for small samples and rankings need enough data", () => {
  assert.deepEqual(wilson(0, 0), { rate: null, lo: null, hi: null, n: 0 });
  const small = wilson(2, 2);
  assert.equal(small.rate, 100);
  assert.ok(small.lo < 40, "2/2 is not proof of 100%");
  const mk = (driver, outcome, n) => Array.from({ length: n }, () => ({ roles: { implementer: { driver } }, outcome, tier: "standard" }));
  const attempts = [...mk("cursor", "merged", 8), ...mk("claude", "merged", 3), ...mk("claude", "blocked", 5)];
  assert.deepEqual(rankDriversByEvidence(attempts, { candidates: ["claude", "cursor", "devin"] }), ["cursor", "claude", "devin"]);
  assert.deepEqual(rankDriversByEvidence([], { candidates: ["claude", "cursor"] }), ["claude", "cursor"], "no evidence: configured order");
  const summary = summarizeAttempts(attempts);
  assert.equal(summary.byModel.find((m) => m.driver === "cursor").enoughData, true);
});

test("post-merge signals mark reverts and follow-up fixes against the original attempt", () => {
  const s = store();
  try {
    const mergedAt = new Date(Date.now() - 3 * 86_400_000).toISOString();
    beginAttempt(s.state, "o/r", 5);
    setOutcome(s.state, "o/r", 5, "merged", { prNumber: 50, mergedAt, changedFiles: ["src/a.ts"] });
    beginAttempt(s.state, "o/r", 6);
    setOutcome(s.state, "o/r", 6, "merged", { prNumber: 60, mergedAt, changedFiles: ["src/b.ts"] });
    const later = new Date(Date.now() - 86_400_000).toISOString();
    const updates = applyPostMergeSignals(s.state, "o/r", [
      { number: 70, title: 'Revert "Add a"', body: "Reverts o/r#50", mergedAt: later, files: [{ path: "src/a.ts" }] },
      { number: 71, title: "fix: crash in b", body: "", mergedAt: later, files: [{ path: "src/b.ts" }] },
      { number: 72, title: "feat: unrelated", body: "", mergedAt: later, files: [{ path: "src/b.ts" }] },
    ]);
    assert.equal(updates.length, 2);
    const byIssue = Object.fromEntries(listAttempts(s.state, { repo: "o/r" }).map((a) => [a.issueNumber, a]));
    assert.equal(byIssue[5].reverted, true);
    assert.deepEqual(byIssue[6].followUpPrs, [71]);
    assert.equal(summarizeAttempts(Object.values(byIssue)).quality.revertRate.rate, 50);
  } finally {
    s.state.close();
    s.done();
  }
});

test("transcripts are redacted, listed, and safe against path traversal", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-transcripts-"));
  try {
    const name = saveTranscript(dir, { repo: "o/r", issueNumber: 3, role: "fixer", driver: "claude", ok: false, lines: ['{"token":"ghp_FAKEtokenFORredactionTEST"}'] });
    assert.equal(listTranscripts(dir, { repo: "o/r", issueNumber: 3 })[0].ok, false);
    assert.match(readTranscript(dir, name), /\[REDACTED\]/);
    assert.equal(readTranscript(dir, "../../etc/passwd"), null);
    assert.equal(redactSecrets("Authorization: Bearer abcdefghijklmnopqrstuvwxyz123"), "Authorization: Bearer [REDACTED]");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("verifier calibration counts review findings after a Gate B pass as misses", () => {
  const s = store();
  try {
    beginAttempt(s.state, "o/r", 8);
    updateAttempt(s.state, "o/r", 8, (a) => {
      a.verdicts.push({ passed: true, defects: 0 });
      a.reviewFindingRounds = 1;
    });
    setOutcome(s.state, "o/r", 8, "merged", { mergedAt: new Date().toISOString() });
    assert.equal(summarizeAttempts(listAttempts(s.state)).verifier.missRate.rate, 100);
  } finally {
    s.state.close();
    s.done();
  }
});
