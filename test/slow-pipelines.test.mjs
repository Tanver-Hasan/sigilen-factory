import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { diagnoseIssue } from "../src/diagnose.mjs";
import { dropQuietCards, finishIssuePipeline, getLiveAgentsSnapshot, startIssuePipeline, updateIssuePipeline } from "../src/drivers/stream-tracker.mjs";
import { autoRetriedWithoutWork, selectAutoUnblockCandidates } from "../src/orchestrator.mjs";
import { createIssueWorktree, isUsableWorktree, removeIssueWorktree, resetWorktreeRefCounts } from "../src/worktree.mjs";

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, stdio: "pipe" }).toString();

test("a working folder that lost its git link is replaced by a fresh checkout of the pushed branch", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vf-broken-"));
  resetWorktreeRefCounts();
  try {
    git(tmp, "init", "-q", "--bare", "-b", "main", "origin.git");
    const seed = path.join(tmp, "seed");
    git(tmp, "clone", "-q", path.join(tmp, "origin.git"), seed);
    fs.writeFileSync(path.join(seed, "a.txt"), "a\n");
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "base");
    git(seed, "push", "-q", "origin", "HEAD:main");
    git(seed, "checkout", "-q", "-b", "factory/issue-7-do-it");
    fs.writeFileSync(path.join(seed, "work.txt"), "pushed work\n");
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "work");
    git(seed, "push", "-q", "origin", "HEAD:factory/issue-7-do-it");
    const reposDir = path.join(tmp, "repos");
    const worktreesDir = path.join(tmp, "wt");
    fs.mkdirSync(reposDir);
    git(reposDir, "clone", "-q", path.join(tmp, "origin.git"), "r");
    const repoConfig = { owner: "o", name: "r", defaultBranch: "main" };

    // What a half-finished removal leaves: files, no .git.
    const broken = path.join(worktreesDir, "r-issue-7");
    fs.mkdirSync(path.join(broken, "node_modules"), { recursive: true });
    fs.writeFileSync(path.join(broken, "README.md"), "left over\n");
    assert.equal(await isUsableWorktree(broken), false);

    const wt = await createIssueWorktree({ reposDir, worktreesDir, repoConfig, issueNumber: 7, title: "Do it" });
    assert.equal(wt.worktreePath, broken);
    assert.equal(wt.resumed, false, "it is not resumed as if it were a checkout");
    assert.equal(await isUsableWorktree(broken), true);
    assert.equal(fs.readFileSync(path.join(broken, "work.txt"), "utf8"), "pushed work\n");
    assert.equal(git(broken, "rev-parse", "--abbrev-ref", "HEAD").trim(), "factory/issue-7-do-it");

    // A healthy checkout is resumed as before.
    const again = await createIssueWorktree({ reposDir, worktreesDir, repoConfig, issueNumber: 7, title: "Do it" });
    assert.equal(again.resumed, true);

    // Removing leaves nothing at the path, also when files git does not know about are in it.
    fs.mkdirSync(path.join(broken, "node_modules", "x"), { recursive: true });
    fs.writeFileSync(path.join(broken, "node_modules", "x", "i.js"), "1\n");
    await removeIssueWorktree(wt.basePath, broken, { force: true });
    assert.equal(fs.existsSync(broken), false);
  } finally {
    resetWorktreeRefCounts();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("a card for an issue that is back in the queue, with nobody working on it, is dropped", () => {
  const repo = "o/cards";
  const stages = { 1: "queued", 2: "queued", 3: "implementing", 4: "queued" };
  for (const n of [1, 2, 3, 4]) {
    startIssuePipeline({ repo, issueNumber: n, title: `t${n}`, tier: "standard" });
    updateIssuePipeline(repo, n, { phase: "gate_b", currentStep: "Gate B-Sec" });
  }
  const later = Date.now() + 45 * 60_000;
  try {
    assert.deepEqual(dropQuietCards({ stageOf: (r, n) => stages[n], now: Date.now() + 60_000 }), [], "a card that changed a minute ago stays");
    const dropped = dropQuietCards({ stageOf: (r, n) => stages[n], isHeld: (r, n) => n === 2, now: later });
    assert.deepEqual(dropped.map((d) => d.issueNumber), [1, 4]);
    assert.equal(dropped[0].step, "Gate B-Sec");
    const left = getLiveAgentsSnapshot().pipelines.filter((p) => p.repo === repo).map((p) => p.issueNumber);
    assert.deepEqual(left, [2, 3], "claimed work and work in a coding stage keep their cards");
  } finally {
    for (const n of [1, 2, 3, 4]) finishIssuePipeline(repo, n);
  }
});

test("the automatic retry leaves alone what the research agent handed to the owner", () => {
  const base = { repo: "o/r", stage: "blocked", reason: "ci-test failed", blockedBaseSha: "aaa", autoUnblockCount: 0 };
  const state = { listItems: () => [{ ...base, issueNumber: 1 }, { ...base, issueNumber: 2, unblock: { action: "needs_owner" } }, { ...base, issueNumber: 3, unblock: { action: "retry" } }] };
  assert.deepEqual(selectAutoUnblockCandidates({ repoFull: "o/r", state, currentMainSha: "bbb" }).map((h) => h.item.issueNumber), [1, 3]);
});

test("an issue the automatic retry moved with no work since is recognised; one that was worked on is not", () => {
  const moved = [
    { at: "2026-11-29T03:01:00.000Z", type: "stage", data: { from: "implementing", to: "blocked" } },
    { at: "2026-11-29T22:14:00.000Z", type: "stage", data: { from: "blocked", to: "implementing" } },
    { at: "2026-11-29T22:14:00.100Z", type: "log", data: { event: "self_heal_auto_unblock_blocked_item" } },
    { at: "2026-11-30T00:20:00.000Z", type: "stuck", data: { stage: "implementing" } },
  ];
  assert.equal(autoRetriedWithoutWork(moved), true);
  assert.equal(autoRetriedWithoutWork([...moved].reverse()), true, "whatever order the events come in");
  assert.equal(autoRetriedWithoutWork([...moved, { at: "2026-11-30T00:30:00.000Z", type: "log", data: { event: "agent_invoke_start" } }]), false);
  // The owner approved it and it was claimed: not the automatic retry.
  assert.equal(autoRetriedWithoutWork([{ at: "2026-11-29T02:26:00.000Z", type: "stage", data: { from: "blocked", to: "approved" } }, { at: "2026-11-29T02:30:00.000Z", type: "stage", data: { from: "approved", to: "implementing" } }]), false);
  assert.equal(autoRetriedWithoutWork([]), false);
});

test("health: a step that keeps failing is stuck, and a leftover card is not running work", () => {
  const now = Date.parse("2026-11-30T10:25:00.000Z");
  const fail = (at) => ({ at, type: "durable_step", data: { step: "PR Pilot pass", status: "failed", detail: "Command failed (git fetch ... -> exit 128): fatal: not a git repository" } });
  const pr = diagnoseIssue({
    item: { issueNumber: 1092, stage: "pr_open", prNumber: 1437, updatedAt: "2026-11-30T10:20:00.000Z" },
    events: [fail("2026-11-30T10:20:20.000Z"), fail("2026-11-30T10:20:15.000Z"), fail("2026-11-30T10:20:10.000Z"), { at: "2026-11-30T10:20:05.000Z", type: "log", data: { event: "shepherd_pr_inspect", level: "info" } }, fail("2026-11-30T10:10:10.000Z"), { at: "2026-11-29T23:50:02.000Z", type: "durable_step", data: { step: "PR Pilot pass", status: "completed", detail: "open" } }],
    live: { pipeline: { currentStep: "PR #1437 opened", updatedAt: "2026-11-30T10:24:00.000Z" } },
    now,
  });
  assert.equal(pr.state, "stuck");
  assert.match(pr.headline, /"PR Pilot pass" has failed 4 times in a row since 2026-11-30 10:10 UTC: .*not a git repository/);

  // One failure followed by a good pass is ordinary.
  const fine = diagnoseIssue({ item: { issueNumber: 5, stage: "pr_open", prNumber: 9, updatedAt: "2026-11-30T10:20:00.000Z" }, events: [{ at: "2026-11-30T10:20:00.000Z", type: "durable_step", data: { step: "PR Pilot pass", status: "completed" } }, fail("2026-11-30T10:10:00.000Z")], live: { pipeline: { currentStep: "PR #9 opened", updatedAt: "2026-11-30T10:24:00.000Z" } }, now });
  assert.equal(fine.state, "running");

  const queued = diagnoseIssue({ item: { issueNumber: 1093, stage: "queued", updatedAt: "2026-11-30T01:45:21.000Z" }, events: [], live: { pipeline: { currentStep: "Gate B-Sec (claude/opus) verifying diff", activeDriver: "claude", updatedAt: "2026-11-30T01:40:00.000Z" } }, now });
  assert.notEqual(queued.state, "running", "a card left at Gate B for a queued issue is not running work");
});

test("an agent is told when its branch no longer merges with main, with the files", async () => {
  const { mainConflictPromptNote } = await import("../src/orchestrator.mjs");
  const { mergeDefaultBranchIfBehind } = await import("../src/worktree.mjs");
  assert.equal(mainConflictPromptNote({ merged: true, behind: 3 }), "");
  const note = mainConflictPromptNote({ merged: false, behind: 12, reason: "conflict", conflictedFiles: ["packages/a/x.ts"] }, "main");
  assert.match(note, /12 commit\(s\) behind origin\/main/);
  assert.match(note, /- packages\/a\/x\.ts/);
  assert.match(note, /git merge origin\/main/);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vf-conf-"));
  try {
    git(tmp, "init", "-q", "--bare", "-b", "main", "origin.git");
    const a = path.join(tmp, "a");
    git(tmp, "clone", "-q", path.join(tmp, "origin.git"), a);
    fs.writeFileSync(path.join(a, "f.txt"), "one\n");
    git(a, "add", "-A");
    git(a, "commit", "-q", "-m", "base");
    git(a, "push", "-q", "origin", "HEAD:main");
    git(a, "checkout", "-q", "-b", "work");
    fs.writeFileSync(path.join(a, "f.txt"), "branch\n");
    git(a, "commit", "-q", "-am", "branch");
    const b = path.join(tmp, "b");
    git(tmp, "clone", "-q", path.join(tmp, "origin.git"), b);
    fs.writeFileSync(path.join(b, "f.txt"), "main moved\n");
    git(b, "commit", "-q", "-am", "main");
    git(b, "push", "-q", "origin", "HEAD:main");
    const sync = await mergeDefaultBranchIfBehind({ worktreePath: a, defaultBranch: "main" });
    assert.equal(sync.merged, false);
    assert.equal(sync.reason, "conflict");
    assert.deepEqual(sync.conflictedFiles, ["f.txt"]);
    assert.equal(fs.readFileSync(path.join(a, "f.txt"), "utf8"), "branch\n", "the branch is left as it was");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("a conflict resolution is scoped when nothing outside the conflicted files changed and no marker is left", async () => {
  const { changesOutside, hasConflictMarkers } = await import("../src/shepherd.mjs");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vf-scope-"));
  try {
    git(tmp, "init", "-q", "-b", "main");
    fs.writeFileSync(path.join(tmp, "c.ts"), "a\n");
    fs.writeFileSync(path.join(tmp, "other.ts"), "o\n");
    git(tmp, "add", "-A");
    git(tmp, "commit", "-q", "-m", "base");
    const before = await changesOutside(tmp, ["c.ts"]);
    fs.writeFileSync(path.join(tmp, "c.ts"), "<<<<<<< HEAD\na\n=======\nb\n>>>>>>> origin/main\n");
    assert.equal(await changesOutside(tmp, ["c.ts"]), before, "an edit to the conflicted file is inside the scope");
    assert.equal(await hasConflictMarkers(tmp, ["c.ts"]), true);
    fs.writeFileSync(path.join(tmp, "c.ts"), "a\nb\n");
    assert.equal(await hasConflictMarkers(tmp, ["c.ts", "gone.ts"]), false);
    fs.writeFileSync(path.join(tmp, "other.ts"), "changed\n");
    assert.notEqual(await changesOutside(tmp, ["c.ts"]), before, "an edit elsewhere is outside it");
    git(tmp, "checkout", "-q", "--", "other.ts");
    fs.writeFileSync(path.join(tmp, "new.ts"), "n\n");
    assert.notEqual(await changesOutside(tmp, ["c.ts"]), before, "so is a new file");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("a step failing three times in a row with the same error is reported once; a success starts over", async () => {
  const { noteStepOutcome } = await import("../src/durable-steps.mjs");
  const map = new Map();
  const fail = (error) => noteStepOutcome("o/r#1:PR Pilot pass", { ok: false, error }, map, 3);
  assert.equal(fail("exit 128: fatal: not a git repository (took 3005 ms)").alert, false);
  assert.equal(fail("exit 128: fatal: not a git repository (took 2714 ms)").alert, false, "numbers in the text do not make it a new error");
  const third = fail("exit 128: fatal: not a git repository (took 2800 ms)");
  assert.deepEqual([third.count, third.alert], [3, true]);
  assert.equal(fail("exit 128: fatal: not a git repository (took 2801 ms)").alert, false, "reported once");
  assert.equal(fail("something else").count, 1);
  noteStepOutcome("o/r#1:PR Pilot pass", { ok: true }, map, 3);
  assert.equal(fail("something else").count, 1);
});
