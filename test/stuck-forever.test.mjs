import assert from "node:assert/strict";
import test from "node:test";
import { durablyOwnedItems, ownerRunIsGone } from "../src/durable-steps.mjs";
import { isFixedFactoryCause, stopRepeatingPipelineError } from "../src/orchestrator.mjs";
import { isAwaitingDeployCheck } from "../src/shepherd.mjs";

test("an item left in the canary stage by a process that died is looked at again", () => {
  assert.equal(isAwaitingDeployCheck({ stage: "merged" }), true);
  assert.equal(isAwaitingDeployCheck({ stage: "monitoring_deploy" }), true);
  assert.equal(isAwaitingDeployCheck({ stage: "deployed" }), false);
  assert.equal(isAwaitingDeployCheck({ stage: "pr_open" }), false);
});

test("only the factory's own opening words mark a block as a fixed factory cause, not quoted check output", () => {
  assert.equal(isFixedFactoryCause("Every implementer CLI failed (last: claude, exit 1)."), true);
  assert.equal(isFixedFactoryCause('Worker "claude" exited with code 124 (timed out).'), true);
  assert.equal(isFixedFactoryCause("The claude CLI was not found in the worker image."), true);
  const quoted = "Gate A failed (affected-test) after 3 fix retries:\n```\nError: request timed out after 5000ms\n/bin/sh: 1: wrangler: not found\n```";
  assert.equal(isFixedFactoryCause(quoted), false, "a test log that says 'timed out' is the code's failure");
  assert.equal(isFixedFactoryCause("Independent Verifier rejected after 2 cycles: the retry path is never timed out."), false);
});

test("a pipeline that throws the same error three times is blocked instead of retried on every pass", async () => {
  const items = new Map();
  const state = {
    getItem: (_repo, n) => items.get(n),
    upsertItem: (_repo, n, patch) => items.set(n, { ...(items.get(n) || {}), ...patch }),
  };
  const blocked = [];
  const block = async (_config, _repoConfig, n, _state, detail) => blocked.push({ n, detail });
  const input = { config: {}, repoConfig: { owner: "o", name: "r" }, state, issueNumber: 7, block };
  const err = new Error("git worktree add failed: 'factory/issue-7' is already checked out at /data/worktrees/x");

  assert.deepEqual(await stopRepeatingPipelineError({ ...input, err }), { counted: true, repeats: 1, blocked: false });
  assert.deepEqual(await stopRepeatingPipelineError({ ...input, err }), { counted: true, repeats: 2, blocked: false });
  assert.deepEqual(await stopRepeatingPipelineError({ ...input, err }), { counted: true, repeats: 3, blocked: true });
  assert.equal(blocked.length, 1);
  assert.match(blocked[0].detail, /failed 3 times with the same error[\s\S]*git worktree add failed/);

  // A shutdown or a network blip says nothing about the issue and is not counted.
  for (const text of ["The operation was aborted", "worker exited with code 143", "read ECONNRESET", "API rate limit exceeded"]) {
    assert.deepEqual(await stopRepeatingPipelineError({ ...input, issueNumber: 8, err: new Error(text) }), { counted: false });
  }
  assert.equal(items.has(8), false);
});

test("an ownership mark is released only when its durable run is known to be gone", () => {
  const repo = "o/r";
  const items = [
    { repo, issueNumber: 1, prNumber: 11, stage: "pr_open", durablePrPilot: true },
    { repo, issueNumber: 2, prNumber: 12, stage: "merged", durableAfterMerge: true },
    { repo, issueNumber: 3, prNumber: 13, stage: "monitoring_deploy", durableAfterMerge: true },
    { repo, issueNumber: 4, prNumber: 14, stage: "pr_open" }, // not marked
    { repo, issueNumber: 5, prNumber: 15, stage: "deployed", durableAfterMerge: true }, // finished: nothing to release
    { repo: "o/other", issueNumber: 6, prNumber: 16, stage: "pr_open", durablePrPilot: true },
  ];
  assert.deepEqual(durablyOwnedItems(items, repo).map((x) => [x.item.issueNumber, x.kind]), [[1, "prPilot"], [2, "afterMerge"], [3, "afterMerge"]]);
  for (const gone of ["none", "completed", "failed", "cancelled"]) assert.equal(ownerRunIsGone(gone), true, gone);
  for (const alive of ["running", "pending", null, undefined]) assert.equal(ownerRunIsGone(alive), false, String(alive));
});

test("a stop on a pull request is lifted when the situation it was made in is gone", async () => {
  const { stopVerdict } = await import("../src/shepherd.mjs");
  const ciStop = { stopRepeating: true, failures: [{ stage: "pr_pilot", check: "ci_unreproducible" }, { stage: "pr_pilot", check: "ci_unreproducible" }] };
  // CI went green afterwards and nothing is left to fix: go on (to the merge).
  assert.equal(stopVerdict({ saved: ciStop, head: "a", ciState: "SUCCESS", mergeable: "MERGEABLE", feedback: 0 }).lift, true);
  // Stopped for CI, CI is fine now, but the branch fell behind main: go on (to the conflict fix).
  assert.match(stopVerdict({ saved: ciStop, head: "a", ciState: "SUCCESS", mergeable: "CONFLICTING" }).why, /CI no longer fails/);
  // Still the same failing CI on the same commit: stay stopped, and remember the situation.
  const same = stopVerdict({ saved: ciStop, head: "a", ciState: "FAILURE", mergeable: "MERGEABLE" });
  assert.deepEqual([same.lift, same.situation], [false, "a|FAILURE|MERGEABLE|0"]);
  assert.equal(stopVerdict({ saved: { ...ciStop, stopSituation: same.situation }, head: "a", ciState: "FAILURE", mergeable: "MERGEABLE" }).lift, false);
  // A new commit, or new review items, is a new situation.
  assert.equal(stopVerdict({ saved: { ...ciStop, stopSituation: same.situation }, head: "b", ciState: "FAILURE", mergeable: "MERGEABLE" }).lift, true);
  // Stopped because the reviewer kept rejecting the fix: green CI alone does not lift it while review items remain.
  const reviewStop = { stopRepeating: true, failures: [{ stage: "pr_pilot", check: "shepherd_gate_b_failed" }], stopSituation: "a|SUCCESS|MERGEABLE|2" };
  assert.equal(stopVerdict({ saved: reviewStop, head: "a", ciState: "SUCCESS", mergeable: "MERGEABLE", feedback: 2 }).lift, false);
  // Nothing is decided while CI runs or GitHub has not computed mergeability.
  assert.deepEqual(stopVerdict({ saved: ciStop, head: "a", ciState: "PENDING", mergeable: "MERGEABLE" }), { lift: false, situation: null });
  assert.deepEqual(stopVerdict({ saved: ciStop, head: "a", ciState: "SUCCESS", mergeable: "UNKNOWN" }), { lift: false, situation: null });
});

test("a job that ran twice on one commit counts once, by its latest run", async () => {
  const { latestCheckRuns } = await import("../src/github.mjs");
  const runs = [
    { id: 3, name: "Verify / Checks", conclusion: "success", started_at: "2026-11-28T16:36:42Z" },
    { id: 2, name: "Verify / Checks", conclusion: "cancelled", started_at: "2026-11-28T16:35:42Z" },
    { id: 1, name: "Cursor Bugbot", conclusion: "success", started_at: "2026-11-28T16:34:30Z" },
  ];
  assert.deepEqual(latestCheckRuns(runs).map((r) => [r.name, r.conclusion]).sort(), [["Cursor Bugbot", "success"], ["Verify / Checks", "success"]]);
  // A later failure replaces an earlier pass too: the latest run is the truth either way.
  assert.equal(latestCheckRuns([{ id: 1, name: "x", conclusion: "success", started_at: "2026-11-28T10:00:00Z" }, { id: 2, name: "x", conclusion: "failure", started_at: "2026-11-28T11:00:00Z" }])[0].conclusion, "failure");
  assert.deepEqual(latestCheckRuns([]), []);
});

test("guide edits are found on an issue that may not carry them, and left alone on one that may", async () => {
  const { protectedGuideEdits } = await import("../src/gates.mjs");
  const changed = ["packages/server/AGENTS.md", "packages/control-plane/AGENTS.md", "packages/server/src/a.ts", "CLAUDE.md", "docs/AGENTS-notes.md"];
  assert.deepEqual(protectedGuideEdits({ changedFiles: changed, issueLabels: ["priority:P1", "security"] }), ["packages/server/AGENTS.md", "packages/control-plane/AGENTS.md", "CLAUDE.md"]);
  assert.deepEqual(protectedGuideEdits({ changedFiles: changed, issueLabels: ["tooling"] }), []);
  assert.deepEqual(protectedGuideEdits({ changedFiles: ["src/a.ts"], issueLabels: [] }), []);
});

test("protected guide edits are put back to the default branch, in a real repository", async () => {
  const { execFileSync } = await import("node:child_process");
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { revertProtectedGuides } = await import("../src/gates.mjs");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vf-guides-"));
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, stdio: "pipe" }).toString();
  try {
    const origin = path.join(root, "origin");
    const work = path.join(root, "work");
    fs.mkdirSync(path.join(origin, "packages", "server"), { recursive: true });
    git(origin, "init", "-q", "-b", "main");
    fs.writeFileSync(path.join(origin, "packages", "server", "AGENTS.md"), "old guide\n");
    fs.writeFileSync(path.join(origin, "a.ts"), "export const a = 1;\n");
    git(origin, "add", "-A");
    git(origin, "commit", "-q", "-m", "base");
    git(root, "clone", "-q", origin, work);
    git(work, "checkout", "-q", "-b", "factory/issue-1");
    fs.writeFileSync(path.join(work, "packages", "server", "AGENTS.md"), "guide rewritten by the fixer\n");
    fs.writeFileSync(path.join(work, "CLAUDE.md"), "a new agent file\n");
    fs.writeFileSync(path.join(work, "a.ts"), "export const a = 2;\n");
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "change");
    const changed = ["packages/server/AGENTS.md", "CLAUDE.md", "a.ts"];
    const reverted = await revertProtectedGuides({ worktreePath: work, repoConfig: { defaultBranch: "main" }, issue: { number: 1, labels: ["security"] }, changedFiles: changed });
    assert.deepEqual(reverted.sort(), ["CLAUDE.md", "packages/server/AGENTS.md"]);
    assert.equal(fs.readFileSync(path.join(work, "packages", "server", "AGENTS.md"), "utf8"), "old guide\n");
    assert.equal(fs.existsSync(path.join(work, "CLAUDE.md")), false, "a guide that does not exist on the default branch is removed");
    assert.equal(fs.readFileSync(path.join(work, "a.ts"), "utf8"), "export const a = 2;\n", "the code change is untouched");
    assert.deepEqual(await revertProtectedGuides({ worktreePath: work, repoConfig: { defaultBranch: "main" }, issue: { number: 1, labels: ["tooling"] }, changedFiles: changed }), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
