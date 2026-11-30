import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { restoreCheckpoint, saveCheckpoint } from "../src/checkpoint.mjs";
import { continuationNote, prFixBudget, prFixKey, recordPrFixRun, wipRecord } from "../src/pr-fix-memory.mjs";

test("PR fix memory: a daily fixer budget per PR that resets cannot bypass; a rejected attempt is saved and continued", async () => {
  const now = Date.parse("2026-11-30T12:00:00Z");
  const runs = (n, hoursAgo) => Array.from({ length: n }, () => new Date(now - hoursAgo * 3_600_000).toISOString());
  assert.deepEqual(prFixBudget({ prFixRuns: runs(5, 2) }, { now }), { allowed: true, runs: 5, limit: 6 });
  assert.deepEqual(prFixBudget({ prFixRuns: [...runs(6, 2), ...runs(10, 30)], shepherdRetries: 0 }, { now }), { allowed: false, runs: 6, limit: 6 }, "older than 24 h does not count; a reset retry counter does not matter");
  const items = new Map();
  const state = { getItem: (r, n) => items.get(`${r}#${n}`), upsertItem: (r, n, patch) => items.set(`${r}#${n}`, { ...(items.get(`${r}#${n}`) || {}), ...patch }) };
  recordPrFixRun(state, "o/r", 7, new Date(now));
  assert.equal(state.getItem("o/r", 7).prFixRuns.length, 1);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-prfix-"));
  const git = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, stdio: "pipe" }).toString().trim();
  try {
    const repo = path.join(dir, "repo");
    fs.mkdirSync(repo);
    git(repo, "init", "-q", "-b", "main");
    fs.writeFileSync(path.join(repo, "a.ts"), "export const a = 1;\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "head");
    const head = git(repo, "rev-parse", "HEAD");
    // The rejected attempt fixed two threads; Gate A rejected it.
    fs.writeFileSync(path.join(repo, "a.ts"), "export const a = 2; // fixed thread T1\n");
    fs.writeFileSync(path.join(repo, "b.ts"), "export const b = 1; // fixed thread T2\n");
    const ck = await saveCheckpoint({ worktreePath: repo, issueNumber: prFixKey(7), push: false });
    assert.equal(ck.saved, true);
    const wip = wipRecord({ head, sha: ck.sha, failedAt: "gate_a", feedback: "lint: b.ts missing semicolon rule", threadActions: [{ id: "T1", action: "fixed" }, { id: "T2", action: "fixed" }], res: { sessionId: "sess-1", driver: "claude" } });
    assert.deepEqual([wip.sessionId, wip.threads.length], ["sess-1", 2]);
    // Next pass: a fresh worktree on the same head gets the attempt back instead of redoing it.
    git(repo, "checkout", "-q", "--", "a.ts");
    fs.rmSync(path.join(repo, "b.ts"));
    const restored = await restoreCheckpoint({ worktreePath: repo, issueNumber: prFixKey(7) });
    assert.equal(restored.restored, true);
    assert.match(fs.readFileSync(path.join(repo, "a.ts"), "utf8"), /fixed thread T1/);
    assert.ok(fs.existsSync(path.join(repo, "b.ts")));
    const note = continuationNote(wip, restored);
    assert.match(note, /Continue your previous attempt[\s\S]*rejected by the checks \(Gate A\)[\s\S]*lint: b\.ts[\s\S]*- T1: fixed\n- T2: fixed/);
    assert.equal(continuationNote(wip, { restored: false }), "", "nothing restored: no note");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
