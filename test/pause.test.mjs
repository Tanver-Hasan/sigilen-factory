import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { diagnoseIssue } from "../src/diagnose.mjs";
import { invokeAgent } from "../src/drivers/index.mjs";
import { stopRepeatingPipelineError } from "../src/orchestrator.mjs";
import { isPaused, PAUSED_MESSAGE, saveWorkInProgress, setPaused } from "../src/pause.mjs";

const tmpState = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-pause-"));
  return { dir, stateFile: path.join(dir, "state.json") };
};

test("pausing is a switch that survives a restart, and work is on by default", () => {
  const { dir, stateFile } = tmpState();
  try {
    assert.equal(isPaused(stateFile), false);
    assert.equal(setPaused(stateFile, true), true);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "switches.json"), "utf8")), { work: false });
    assert.equal(setPaused(stateFile, false), false);
    assert.equal(isPaused(""), false, "no state file: nothing can be paused");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("while paused no pipeline agent starts, and one stopped by the pause is not a failure of the CLI or the issue", async () => {
  const { dir, stateFile } = tmpState();
  const config = { runtime: { stateFile, implementerDriver: "claude", implementerFailover: "", verifierDriver: "claude", verifierFailover: "", models: { claude: {} } }, budgets: { rateLimitCooldownMin: 20 } };
  const cooldowns = [];
  const state = { data: {}, isDriverCoolingDown: () => false, setDriverCooldown: (...a) => cooldowns.push(a), save: () => {} };
  const issueLogger = { fields: { repo: "o/r", issue: 7 }, info() {}, warn() {}, error() {}, debug() {} };
  let started = 0;
  try {
    setPaused(stateFile, true);
    await assert.rejects(
      invokeAgent({ config, state, logger: issueLogger, role: "implementer", prompt: "x", worktreePath: dir, baseRepoPath: dir, sandboxRunner: async () => (started++, { code: 0, stdout: "ok", stderr: "", durationMs: 1 }) }),
      (err) => err.message === PAUSED_MESSAGE && err.paused === true
    );
    assert.equal(started, 0, "nothing was started");

    // A run that was already going when the owner paused: its container is stopped, the run ends with 137.
    setPaused(stateFile, false);
    await assert.rejects(
      invokeAgent({
        config,
        state,
        logger: issueLogger,
        role: "fixer",
        prompt: "x",
        worktreePath: dir,
        baseRepoPath: dir,
        sandboxRunner: async () => {
          setPaused(stateFile, true);
          return { code: 137, stdout: "", stderr: "", durationMs: 1 };
        },
      }),
      (err) => err.paused === true
    );
    assert.deepEqual(cooldowns, [], "the CLI is not put on a cooldown");

    // A chat with the planner has no issue: it still runs while work is paused.
    const chat = await invokeAgent({ config, state, logger: { fields: {}, info() {}, warn() {}, error() {} }, role: "verifier", prompt: "x", worktreePath: dir, baseRepoPath: dir, readOnly: true, sandboxRunner: async () => ({ code: 0, stdout: "hello", stderr: "", durationMs: 1 }) });
    assert.equal(chat.ok, true);

    // The pause is not counted towards blocking the issue.
    const items = new Map();
    const st = { getItem: (_r, n) => items.get(n), upsertItem: (_r, n, p) => items.set(n, { ...(items.get(n) || {}), ...p }) };
    assert.deepEqual(await stopRepeatingPipelineError({ config, repoConfig: { owner: "o", name: "r" }, state: st, issueNumber: 7, err: new Error(PAUSED_MESSAGE), block: async () => assert.fail("must not block") }), { counted: false });
  } finally {
    setPaused(stateFile, false);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("pausing saves the unfinished work of every issue that has some", async () => {
  const records = [];
  const out = await saveWorkInProgress({
    items: [
      { repo: "o/r", issueNumber: 1, stage: "implementing" },
      { repo: "o/r", issueNumber: 2, stage: "gate_b_rework" },
      { repo: "o/r", issueNumber: 3, stage: "gate_a" },
      { repo: "o/r", issueNumber: 4, stage: "pr_open" },
      { repo: "o/r", issueNumber: 5, stage: "blocked" },
    ],
    worktreeFor: (it) => `/wt/${it.issueNumber}`,
    exists: (dir) => dir !== "/wt/3",
    save: async ({ issueNumber }) => (issueNumber === 1 ? { saved: true, pushed: true, sha: "a" } : { saved: true, pushed: false, sha: "b", blocked: "security scan" }),
    record: (it, patch) => records.push([it.issueNumber, Object.keys(patch).sort().join(",")]),
    now: () => "T",
  });
  assert.deepEqual(out.map((o) => [o.issue, o.saved, o.onGithub ?? null]), [[1, true, true], [2, true, false], [3, false, null]], "issues with a pull request or no work in progress are left alone");
  assert.match(out[2].why, /no worktree/);
  assert.ok(records.some(([n, keys]) => n === 2 && keys === "checkpointAt,checkpointOnGithub,checkpointSha"));
});

test("Pipeline health says an issue is paused by the owner instead of calling it stuck", () => {
  const now = Date.parse("2026-11-30T02:00:00Z");
  const item = { issueNumber: 9, stage: "gate_b_rework", updatedAt: new Date(now - 3 * 3_600_000).toISOString() };
  const d = diagnoseIssue({ item, paused: true, now, slots: { used: 0, max: 3 } });
  assert.deepEqual([d.state, d.waitingFor], ["waiting", "you to resume work"]);
  assert.match(d.headline, /^Paused by you: its work is saved \(it was at gate b rework\)\.$/);
  assert.equal(diagnoseIssue({ item, paused: false, now, slots: { used: 0, max: 3 } }).state, "stuck");
});
