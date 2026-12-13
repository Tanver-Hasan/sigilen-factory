import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { diagnoseIssue } from "../src/diagnose.mjs";
import { dropQuietCards, finishIssuePipeline, getLiveAgentsSnapshot, startIssuePipeline, updateIssuePipeline } from "../src/drivers/stream-tracker.mjs";
import { autoRetriedWithoutWork, selectAutoUnblockCandidates } from "../src/orchestrator.mjs";
import { commitAndPush, createIssueWorktree, isUsableWorktree, removeIssueWorktree, resetWorktreeRefCounts } from "../src/worktree.mjs";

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

test("a locked worktree record whose folder is gone (an add cut off by a restart) does not block a new checkout", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vf-locked-"));
  resetWorktreeRefCounts();
  try {
    git(tmp, "init", "-q", "--bare", "-b", "main", "origin.git");
    const seed = path.join(tmp, "seed");
    git(tmp, "clone", "-q", path.join(tmp, "origin.git"), seed);
    fs.writeFileSync(path.join(seed, "a.txt"), "a\n");
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "base");
    git(seed, "push", "-q", "origin", "HEAD:main");
    git(seed, "checkout", "-q", "-b", "factory/issue-8-pilot");
    fs.writeFileSync(path.join(seed, "work.txt"), "pushed work\n");
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "work");
    git(seed, "push", "-q", "origin", "HEAD:factory/issue-8-pilot");
    const reposDir = path.join(tmp, "repos");
    const worktreesDir = path.join(tmp, "wt");
    fs.mkdirSync(reposDir);
    git(reposDir, "clone", "-q", path.join(tmp, "origin.git"), "r");
    const base = path.join(reposDir, "r");
    const repoConfig = { owner: "o", name: "r", defaultBranch: "main" };

    // What a cut-off `git worktree add` leaves: a record locked "initializing", holding the branch, and no folder.
    const target = path.join(worktreesDir, "r-issue-8");
    git(base, "worktree", "add", "-q", "-B", "factory/issue-8-pilot", target, "origin/factory/issue-8-pilot");
    git(base, "worktree", "lock", "--reason", "initializing", target);
    fs.rmSync(target, { recursive: true, force: true });
    assert.throws(() => git(base, "worktree", "add", "-B", "factory/issue-8-pilot", target, "origin/factory/issue-8-pilot"), /already|locked|missing/i);

    const wt = await createIssueWorktree({ reposDir, worktreesDir, repoConfig, issueNumber: 8, title: "Pilot" });
    assert.equal(wt.worktreePath, target);
    assert.equal(wt.resumed, false);
    assert.equal(await isUsableWorktree(target), true);
    assert.equal(fs.readFileSync(path.join(target, "work.txt"), "utf8"), "pushed work\n");
    assert.equal(git(target, "rev-parse", "--abbrev-ref", "HEAD").trim(), "factory/issue-8-pilot");

    // A dangling symlink at the checkout path (an agent pointed it at a race partner's folder, since removed).
    await removeIssueWorktree(wt.basePath, target, { force: true });
    fs.symlinkSync(path.join(worktreesDir, "r-issue-8-alt"), target);
    const relinked = await createIssueWorktree({ reposDir, worktreesDir, repoConfig, issueNumber: 8, title: "Pilot" });
    assert.equal(fs.lstatSync(target).isSymbolicLink(), false);
    assert.equal(relinked.resumed, false);
    assert.equal(fs.readFileSync(path.join(target, "work.txt"), "utf8"), "pushed work\n");
  } finally {
    resetWorktreeRefCounts();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

/** A bare origin with main, a clone in repos/r, and `factory/issue-<n>-<slug>` pushed with one commit. */
function seedOrigin(tmp, branch) {
  git(tmp, "init", "-q", "--bare", "-b", "main", "origin.git");
  const seed = path.join(tmp, "seed");
  git(tmp, "clone", "-q", path.join(tmp, "origin.git"), seed);
  fs.writeFileSync(path.join(seed, "a.txt"), "a\n");
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "base");
  git(seed, "push", "-q", "origin", "HEAD:main");
  git(seed, "checkout", "-q", "-b", branch);
  fs.writeFileSync(path.join(seed, "work.txt"), "pushed work\n");
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "work");
  git(seed, "push", "-q", "origin", `HEAD:${branch}`);
  const reposDir = path.join(tmp, "repos");
  fs.mkdirSync(reposDir);
  git(reposDir, "clone", "-q", path.join(tmp, "origin.git"), "r");
  return { seed, reposDir, worktreesDir: path.join(tmp, "wt"), base: path.join(reposDir, "r"), repoConfig: { owner: "o", name: "r", defaultBranch: "main" } };
}

test("the plain checkout continues in the race partner's worktree when only its -alt branch was pushed", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vf-alt-"));
  resetWorktreeRefCounts();
  try {
    const branch = "factory/issue-9-budget-alt";
    const { reposDir, worktreesDir, base, repoConfig } = seedOrigin(tmp, branch);
    const alt = path.join(worktreesDir, "r-issue-9-alt");
    git(base, "worktree", "add", "-q", "-B", branch, alt, `origin/${branch}`);

    const wt = await createIssueWorktree({ reposDir, worktreesDir, repoConfig, issueNumber: 9, title: "A different title now" });
    assert.equal(path.resolve(wt.worktreePath), path.resolve(alt), "it continues where the branch is checked out, instead of failing to add it twice");
    assert.equal(wt.branch, branch);
    assert.equal(wt.resumed, true);
    assert.equal(fs.existsSync(path.join(worktreesDir, "r-issue-9")), false);

    // The race variant never takes over another attempt's checkout: the race deletes the loser's folder, which
    // would be the winner's too (#1143 looped that way). With its branch held elsewhere it fails, and the race is skipped.
    const plain = path.join(worktreesDir, "r-issue-11");
    const plainBranch = "factory/issue-11-budget-alt";
    git(path.join(tmp, "seed"), "push", "-q", "origin", `HEAD:${plainBranch}`);
    git(base, "fetch", "-q", "origin");
    git(base, "worktree", "add", "-q", "-B", plainBranch, plain, `origin/${plainBranch}`);
    await assert.rejects(
      createIssueWorktree({ reposDir, worktreesDir, repoConfig, issueNumber: 11, title: "Budget", variant: "alt" }),
      /already checked out|is already used by worktree/
    );
    assert.equal(fs.existsSync(path.join(worktreesDir, "r-issue-11-alt")), false);
  } finally {
    resetWorktreeRefCounts();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("a push rejected because someone else pushed to the branch takes their commits in and pushes again", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vf-push-"));
  resetWorktreeRefCounts();
  const prevName = process.env.FACTORY_GIT_NAME;
  try {
    const branch = "factory/issue-10-saml";
    const { seed, reposDir, worktreesDir, repoConfig } = seedOrigin(tmp, branch);
    const wt = await createIssueWorktree({ reposDir, worktreesDir, repoConfig, issueNumber: 10, title: "saml" });
    assert.equal(wt.branch, branch);

    // Another author (Devin's GitHub integration on #1434) pushes a commit to the same branch.
    fs.writeFileSync(path.join(seed, "generated.md"), "regenerated\n");
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "Regenerate docs");
    git(seed, "push", "-q", "origin", `HEAD:${branch}`);

    fs.writeFileSync(path.join(wt.worktreePath, "fix.txt"), "factory fix\n");
    await commitAndPush(wt.worktreePath, branch, "factory fix");

    const remoteFiles = git(tmp, "--git-dir", path.join(tmp, "origin.git"), "ls-tree", "--name-only", branch).split("\n").filter(Boolean);
    assert.ok(remoteFiles.includes("fix.txt"), "the factory's commit is on the branch");
    assert.ok(remoteFiles.includes("generated.md"), "the other author's commit is kept");
  } finally {
    if (prevName === undefined) delete process.env.FACTORY_GIT_NAME;
    else process.env.FACTORY_GIT_NAME = prevName;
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

test("known errors have a cure, and a failing step climbs the ladder: cure, refresh, report", async () => {
  const { applyCure, brokenWorktrees, cureFor, ladderRung, removeStaleLocks } = await import("../src/self-heal.mjs");
  assert.equal(cureFor("exit 128: fatal: not a git repository (or any parent up to mount point /)").id, "recreate_worktree");
  assert.equal(cureFor("fatal: Unable to create '/data/repos/r/.git/index.lock': File exists.").id, "remove_stale_lock");
  assert.equal(cureFor("fatal: 'factory/issue-7' is already checked out at '/data/worktrees/r-issue-7'").id, "prune_worktrees");
  assert.equal(cureFor("EACCES: permission denied, open '/data/worktrees/r-issue-7/a.ts'").id, "fix_ownership");
  assert.equal(cureFor("error: cannot lock ref 'refs/remotes/origin/x': unable to resolve reference").id, "prune_refs");
  assert.equal(cureFor("AssertionError: expected 200 to equal 500"), null);

  const cure = cureFor("not a git repository");
  assert.equal(ladderRung({ count: 1, cure, tried: [] }), "cure");
  assert.equal(ladderRung({ count: 2, cure, tried: ["recreate_worktree"] }), "refresh", "the cure did not help: reset the surroundings");
  assert.equal(ladderRung({ count: 3, cure, tried: ["recreate_worktree", "refresh"] }), "report");
  assert.equal(ladderRung({ count: 1, cure: null, tried: [] }), "retry");
  assert.equal(ladderRung({ count: 2, cure: null, tried: [] }), "refresh");
  assert.equal(ladderRung({ count: 4, cure: null, tried: ["refresh"] }), "report");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vf-cure-"));
  try {
    const base = path.join(tmp, "repos", "r");
    fs.mkdirSync(base, { recursive: true });
    git(base, "init", "-q", "-b", "main");
    fs.writeFileSync(path.join(base, "a.txt"), "a\n");
    git(base, "add", "-A");
    git(base, "commit", "-q", "-m", "base");
    const worktreesDir = path.join(tmp, "wt");
    // A lock nobody has touched for an hour goes; a fresh one stays.
    const old = path.join(base, ".git", "index.lock");
    fs.writeFileSync(old, "");
    fs.utimesSync(old, new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000));
    fs.writeFileSync(path.join(base, ".git", "HEAD.lock"), "");
    assert.deepEqual(removeStaleLocks([path.join(base, ".git")]).map((f) => path.basename(f)), ["index.lock"]);
    fs.rmSync(path.join(base, ".git", "HEAD.lock"));

    // A folder without a git link is removed; a working checkout is left alone.
    const brokenDir = path.join(worktreesDir, "r-issue-9");
    fs.mkdirSync(path.join(brokenDir, "node_modules"), { recursive: true });
    const good = path.join(worktreesDir, "r-issue-10");
    git(base, "worktree", "add", "-q", "-b", "w10", good, "HEAD");
    const found = await brokenWorktrees({ items: [{ issueNumber: 9, worktreePath: brokenDir }, { issueNumber: 10, worktreePath: good }, { issueNumber: 11, worktreePath: path.join(worktreesDir, "gone") }, { issueNumber: 12, worktreePath: brokenDir }], isBusy: (it) => it.issueNumber === 12 });
    assert.deepEqual(found, [{ issueNumber: 9, worktreePath: brokenDir }]);
    assert.equal((await applyCure("recreate_worktree", { basePath: base, worktreesDir, worktreePath: good })).applied, false);
    assert.equal(fs.existsSync(good), true);
    assert.equal((await applyCure("recreate_worktree", { basePath: base, worktreesDir, worktreePath: brokenDir })).applied, true);
    assert.equal(fs.existsSync(brokenDir), false);
    // The refresh for a pull request pass drops even a working checkout: its branch is on GitHub.
    assert.equal((await applyCure("refresh", { basePath: base, worktreesDir, worktreePath: good, force: true })).applied, true);
    assert.equal(fs.existsSync(good), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("a record that says being built under a label that says stopped is corrected", async () => {
  const { reconcileAll } = await import("../src/reconcile.mjs");
  const old = new Date(Date.now() - 3 * 3_600_000).toISOString();
  const items = new Map([
    [1039, { repo: "o/r", issueNumber: 1039, stage: "implementing", updatedAt: old, failures: [{ text: "Gate A failed (ci-test)" }] }],
    [5, { repo: "o/r", issueNumber: 5, stage: "implementing", updatedAt: new Date().toISOString() }],
    [6, { repo: "o/r", issueNumber: 6, stage: "implementing", updatedAt: old }],
  ]);
  const state = { getItem: (r, n) => items.get(n), upsertItem: (r, n, patch) => items.set(n, { ...items.get(n), ...patch }) };
  const res = await reconcileAll({
    config: { labels: { queued: "factory:queued", inProgress: "factory:in-progress", blocked: "factory:blocked", needsApproval: "needs-owner-approval" } },
    repoConfig: { owner: "o", name: "r" },
    state,
    openIssues: [{ number: 1039, labels: ["needs-owner-approval"] }, { number: 5, labels: ["needs-owner-approval"] }, { number: 6, labels: ["factory:in-progress"] }],
    editLabels: async () => {},
  });
  assert.equal(items.get(1039).stage, "blocked");
  assert.equal(items.get(1039).reason, "Gate A failed (ci-test)");
  assert.equal(items.get(5).stage, "implementing", "touched a moment ago: left alone");
  assert.equal(items.get(6).stage, "implementing", "no stopping label: left alone");
  assert.deepEqual(res.fixed.map((f) => f.issue), [1039]);
});

test("webhooks: a push to main and a comment by a person on a pull request wake PR Pilot; polling slows while events arrive", async () => {
  const { routeGitHubWebhook, shouldPoll, webhooksAlive } = await import("../src/webhook.ts");
  const repository = { name: "VerifyX", default_branch: "main" };
  assert.equal(routeGitHubWebhook("push", { ref: "refs/heads/main", repository })?.signalType, "github.push.default_branch");
  assert.equal(routeGitHubWebhook("push", { ref: "refs/heads/factory/issue-1-x", repository }), null);
  assert.equal(routeGitHubWebhook("push", { ref: "refs/heads/main", deleted: true, repository }), null);
  const comment = (sender, pull) => routeGitHubWebhook("issue_comment", { action: "created", issue: { number: 1437, labels: [], ...(pull ? { pull_request: {} } : {}) }, sender, repository });
  assert.deepEqual([comment({ type: "User" }, true)?.action, comment({ type: "User" }, true)?.prNumber], ["shepherd", 1437]);
  assert.equal(comment({ type: "Bot" }, true), null, "comments by apps do not wake it");
  assert.equal(comment({ type: "User" }, false), null, "a comment on an issue that is not waiting is not a pull request event");

  const now = Date.parse("2026-11-30T12:00:00Z");
  assert.equal(webhooksAlive(0, now), false);
  assert.equal(webhooksAlive(now - 5 * 60_000, now), true);
  assert.equal(webhooksAlive(now - 45 * 60_000, now), false);
  assert.deepEqual([1, 2, 3, 4, 5].map((t) => shouldPoll(t, 0, now, 5)), [true, true, true, true, true], "no webhooks: every tick");
  assert.deepEqual([1, 2, 3, 4, 5].map((t) => shouldPoll(t, now - 60_000, now, 5)), [false, false, false, false, true]);
});

test("generated files in a conflict are taken from main; the rest go to the agent", async () => {
  const { takeGeneratedFromMain } = await import("../src/shepherd.mjs");
  const generated = [{ path: "packages/cp/src/lib/tenant-migrations.generated.ts", command: "node scripts/gen.mjs" }, { path: "docs/no-command.md" }];
  assert.deepEqual(takeGeneratedFromMain(["packages/cp/src/lib/tenant-migrations.generated.ts", "packages/server/src/a.ts", "docs/no-command.md"], generated), {
    taken: ["packages/cp/src/lib/tenant-migrations.generated.ts"],
    rest: ["packages/server/src/a.ts", "docs/no-command.md"],
  });
  assert.deepEqual(takeGeneratedFromMain(["a.ts"], []), { taken: [], rest: ["a.ts"] });
});

test("a pull request waiting for the owner's answer is not worked again until something changes", async () => {
  const { waitingForOwnerAnswer } = await import("../src/shepherd.mjs");
  const asked = { stage: "needs_owner_approval", decisionAsked: { at: "2026-11-30T02:24:00Z" } };
  assert.equal(waitingForOwnerAnswer({ saved: asked, ciState: "SUCCESS", mergeable: "MERGEABLE" }), true);
  assert.equal(waitingForOwnerAnswer({ saved: asked, ownerAnswers: [{ createdAt: "2026-11-30T01:00:00Z" }], ciState: "SUCCESS", mergeable: "MERGEABLE" }), true, "a comment from before the question is not the answer");
  assert.equal(waitingForOwnerAnswer({ saved: asked, ownerAnswers: [{ createdAt: "2026-11-30T09:00:00Z" }], ciState: "SUCCESS", mergeable: "MERGEABLE" }), false, "the owner answered on the issue");
  assert.equal(waitingForOwnerAnswer({ saved: asked, ciState: "FAILURE", mergeable: "MERGEABLE" }), false, "a CI failure is fixed without the answer");
  assert.equal(waitingForOwnerAnswer({ saved: asked, ciState: "SUCCESS", mergeable: "CONFLICTING" }), false, "so is a conflict");
  assert.equal(waitingForOwnerAnswer({ saved: { ...asked, stage: "pr_open", retriedByOwner: true }, ciState: "SUCCESS", mergeable: "MERGEABLE" }), false, "the owner acted in Needs you");
  assert.equal(waitingForOwnerAnswer({ saved: { stage: "needs_owner_approval" }, ciState: "SUCCESS", mergeable: "MERGEABLE" }), false, "a stop with no question asked by a fixer is handled elsewhere");
});

test("criteria moved to another issue do not fail the change", async () => {
  const { acceptMovedCriteria } = await import("../src/finding-check.mjs");
  const verdict = {
    verdict: "FAIL",
    criteria: [
      { criterion: "Part 1: inbound receiver revokes tokens", status: "FAIL", evidence: "[devin/default] Explicitly out of scope for this PR, listed in split_off by the task brief." },
      { criterion: "Part 2: organization events reach the organization's stream", status: "PASS", evidence: "event-publisher.ts:78" },
      { criterion: "7-day block watch and deployed probes", status: "DEFERRED", evidence: "Moved to the owner rollout issues under #1128 by the re-scope." },
    ],
    defects: [{ severity: "minor", issue: "org-event branches skip recordTenantEvent" }],
  };
  const out = acceptMovedCriteria({ verdict, hasSplitOff: true });
  assert.equal(out.flippedToPass, true);
  assert.equal(out.verdict.verdict, "PASS");
  assert.deepEqual(out.verdict.criteria.map((c) => c.status), ["SPLIT_OFF", "PASS", "SPLIT_OFF"]);

  // Without a recorded split-off, "split off" alone is not enough; naming the issue it went to is.
  assert.equal(acceptMovedCriteria({ verdict: { ...verdict, criteria: [verdict.criteria[0]] }, hasSplitOff: false }).moved.length, 0);
  assert.equal(acceptMovedCriteria({ verdict: { ...verdict, criteria: [verdict.criteria[2]] }, hasSplitOff: false }).flippedToPass, true);

  // A real failure, or a serious defect, still fails it.
  const real = { ...verdict, criteria: [...verdict.criteria, { criterion: "Console shows the organization", status: "FAIL", evidence: "The rework deleted the Organization select." }] };
  assert.equal(acceptMovedCriteria({ verdict: real, hasSplitOff: true }).flippedToPass, false);
  assert.equal(acceptMovedCriteria({ verdict: { ...verdict, defects: [{ severity: "major", issue: "tenant not scoped" }] }, hasSplitOff: true }).flippedToPass, false);
  assert.equal(acceptMovedCriteria({ verdict: { verdict: "FAIL", criteria: [{ criterion: "x", status: "FAIL", evidence: "missing" }] }, hasSplitOff: true }).moved.length, 0);
});

test("a worktree's git admin folder is found from its .git file", async () => {
  const { worktreeAdminDir } = await import("../src/worktree.mjs");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vf-admin-"));
  try {
    git(tmp, "init", "-q", "-b", "main");
    fs.writeFileSync(path.join(tmp, "a.txt"), "a\n");
    git(tmp, "add", "-A");
    git(tmp, "commit", "-q", "-m", "base");
    const wt = path.join(tmp, "wt");
    git(tmp, "worktree", "add", "-q", "-b", "w", wt, "HEAD");
    const admin = worktreeAdminDir(wt);
    assert.ok(admin && fs.existsSync(path.join(admin, "HEAD")), String(admin));
    assert.equal(path.basename(path.dirname(admin)), "worktrees");
    assert.equal(worktreeAdminDir(tmp), null, "a plain repository has a .git folder, not a file");
    assert.equal(worktreeAdminDir(path.join(tmp, "missing")), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Devin's analysis comments do not hold a pull request; bug and security comments do", async () => {
  const { assessDevinReview, isAdvisoryThread } = await import("../src/devin-review.mjs");
  const { collectActionablePrFeedback } = await import("../src/shepherd.mjs");
  const thread = (id, kind) => ({
    id,
    isResolved: false,
    isOutdated: false,
    path: "a.ts",
    comments: { nodes: [{ id: id + "c", author: { login: "devin-ai-integration" }, body: `<!-- devin-review-comment {"id": "X_${id}", "file_path": "a.ts", "kind": "${kind}"} -->\n\n🔍 **No refresh test for saved endpoints**` }] },
  });
  const analysis = thread("t1", "analysis");
  assert.equal(isAdvisoryThread(analysis), true);
  assert.equal(isAdvisoryThread(thread("t2", "bug")), false);
  assert.equal(isAdvisoryThread(thread("t3", "security")), false);
  assert.equal(isAdvisoryThread({ comments: { nodes: [{ author: { login: "someone" }, body: '<!-- devin-review-comment {"kind": "analysis"} -->' }] } }), false, "only Devin's own comments");

  const pr = { headRefOid: "abc", reviewThreads: { nodes: [analysis] }, reviews: { nodes: [{ author: { login: "devin-ai-integration" }, state: "COMMENTED", commit: { oid: "abc" } }] } };
  assert.equal(assessDevinReview({ pr, saved: {} }).status, "clear", "only an analysis comment: the review is clear");
  const withBug = { ...pr, reviewThreads: { nodes: [analysis, thread("t2", "bug")] } };
  assert.equal(assessDevinReview({ pr: withBug, saved: {} }).status, "comments");

  const fb = collectActionablePrFeedback(withBug, [], { allowedBots: ["devin-ai-integration"] });
  assert.deepEqual(fb.unresolvedThreads.map((t) => t.id), ["t2"]);
  assert.deepEqual(fb.advisoryThreads.map((t) => t.id), ["t1"]);

  process.env.FACTORY_DEVIN_ANALYSIS_BLOCKS = "true";
  try {
    assert.equal(isAdvisoryThread(analysis), false);
  } finally {
    delete process.env.FACTORY_DEVIN_ANALYSIS_BLOCKS;
  }
});

test("a date in a branch name is not an issue number", async () => {
  const { parseIssueNumberFromPr } = await import("../src/shepherd.mjs");
  assert.equal(parseIssueNumberFromPr("factory/issue-1092-org-organization"), 1092);
  assert.equal(parseIssueNumberFromPr("fix/1208-deploy"), 1208);
  assert.equal(parseIssueNumberFromPr("docs/threat-model-refresh-2026-11-30", "Refresh the threat model register (2026-11-30)"), null);
  assert.equal(parseIssueNumberFromPr("docs/threat-model-refresh-2026-11-30", "Refresh for #1290"), 1290);
  assert.equal(parseIssueNumberFromPr("feat/wildcard-default", ""), null);
});

test("the threat model is found where the repository keeps it now, or where it used to", async () => {
  const { threatModelPaths } = await import("../src/threat-model-merge.mjs");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vf-tm-"));
  try {
    assert.equal(threatModelPaths(tmp).json, "docs/security/threat-model/threats.json", "the current place when neither exists");
    fs.mkdirSync(path.join(tmp, "architecture", "threat-model"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "architecture", "threat-model", "threats.json"), "{}");
    assert.equal(threatModelPaths(tmp).json, "architecture/threat-model/threats.json", "an older branch still has it in architecture/");
    fs.mkdirSync(path.join(tmp, "docs", "security", "threat-model"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "docs", "security", "threat-model", "threats.json"), "{}");
    assert.deepEqual(threatModelPaths(tmp), { dir: "docs/security/threat-model", json: "docs/security/threat-model/threats.json", md: "docs/security/threat-model/REGISTER.md" });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("an issue rebuilt on main is started work; a plain queued issue is not", async () => {
  const { isStartedItem } = await import("../src/orchestrator.mjs");
  assert.equal(isStartedItem({ stage: "queued", rebuiltFromPr: 1502, previousWork: { branch: "factory-archive/issue-1093-pr-1502" } }), true);
  assert.equal(isStartedItem({ stage: "queued" }), false);
  assert.equal(isStartedItem({ stage: "implementing" }), true);
  assert.equal(isStartedItem({ stage: "pr_open" }), false);
  assert.equal(isStartedItem(null), false);
});

test("a tool config file does not turn a test-only change into one that needs screens", async () => {
  const { uiCoverageGap } = await import("../src/gates.mjs");
  const issueBody = "## Acceptance criteria\n- The console screens for second factors are covered by browser tests";
  const uiPackages = ["packages/dashboard"];
  assert.equal(uiCoverageGap({ issueBody, uiPackages, changedFiles: ["packages/e2e/src/specs/factors/totp.spec.ts", "packages/server/cloudflare.config.ts"] }), false);
  assert.equal(uiCoverageGap({ issueBody, uiPackages, changedFiles: ["packages/server/src/routes/factors.ts"] }), true, "product code without a screen still needs one");
});

test("a deploy failure is read from the job that failed, not from a job that always fails", async () => {
  const { failedLogExcerpt } = await import("../src/github.mjs");
  const { classifyDeployFailure } = await import("../src/shepherd.mjs");
  const log = [
    "Onboard sending domain\tEnsure Email Sending domain\t2026 {\"event\":\"email_sending_list_failed\",\"status\":403,\"error\":\"10000 Authentication error\"}",
    "Onboard sending domain\tEnsure Email Sending domain\t2026 ##[error]Process completed with exit code 1.",
    ...Array.from({ length: 60 }, (_, i) => "Check free hosted runner\tRun check\t2026 noise line " + i + " " + "x".repeat(120)),
  ].join("\n");
  const excerpt = failedLogExcerpt(log);
  assert.match(excerpt, /Authentication error/);
  assert.doesNotMatch(excerpt, /noise line/);
  assert.equal(classifyDeployFailure(excerpt).category, "auth_or_quota");
});

test("a queued record under the owner-decision label is shown as waiting for the owner", async () => {
  const { reconcileAll } = await import("../src/reconcile.mjs");
  const items = new Map([
    [1092, { repo: "o/r", issueNumber: 1092, stage: "queued", rebuiltFromPr: 1505 }],
    [7, { repo: "o/r", issueNumber: 7, stage: "queued" }],
  ]);
  const state = { getItem: (r, n) => items.get(n), upsertItem: (r, n, patch) => items.set(n, { ...items.get(n), ...patch }) };
  await reconcileAll({
    config: { labels: { queued: "factory:queued", inProgress: "factory:in-progress", blocked: "factory:blocked", needsApproval: "needs-owner-approval" } },
    repoConfig: { owner: "o", name: "r" },
    state,
    openIssues: [{ number: 1092, labels: ["needs-owner-approval"] }, { number: 7, labels: ["factory:queued"] }],
    editLabels: async () => {},
  });
  assert.equal(items.get(1092).stage, "needs_owner_approval");
  assert.equal(items.get(7).stage, "queued");
});

test("the custom-role journey creates, checks and always deletes its role, and says why it cannot run", async () => {
  const { runCustomRoleJourney } = await import("../src/post-deploy-checks.mjs");
  const calls = [];
  const roles = new Map();
  const reply = (status, json) => ({ status, json: async () => json });
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    calls.push(`${init.method} ${u.pathname}`);
    if (u.pathname === "/token") return reply(200, { access_token: "t" });
    const m = u.pathname.match(/^\/management\/roles(?:\/([^/]+))?(\/scopes)?$/);
    if (init.method === "POST") { const b = JSON.parse(init.body); roles.set(b.id, { id: b.id, scopes: [] }); return reply(201, roles.get(b.id)); }
    const id = decodeURIComponent(m[1]);
    if (init.method === "PUT") { roles.get(id).scopes = JSON.parse(init.body).scopes; return reply(200, {}); }
    if (init.method === "DELETE") { roles.delete(id); return reply(204, null); }
    return m[2] ? reply(200, { scopes: roles.get(id).scopes }) : reply(200, roles.get(id));
  };
  const res = await runCustomRoleJourney({ base: "https://test3.example", clientId: "c", clientSecret: "s", fetchImpl, now: 1 });
  assert.equal(res.ok, true);
  assert.equal(roles.size, 0, "the role it created is gone");
  assert.deepEqual(calls, ["POST /token", "POST /management/roles", "PUT /management/roles/factory-probe-1/scopes", "GET /management/roles/factory-probe-1", "GET /management/roles/factory-probe-1/scopes", "DELETE /management/roles/factory-probe-1"]);

  const noScope = await runCustomRoleJourney({ base: "https://test3.example", clientId: "c", clientSecret: "s", fetchImpl: async () => reply(400, { error: "invalid_scope" }) });
  assert.match(noScope.skipped, /not granted management:roles:read/);
  assert.equal(JSON.stringify(noScope).includes('"s"'), false, "no secret in the result");
  assert.match((await runCustomRoleJourney({ base: "https://x" })).skipped, /missing FACTORY_TEST_TENANT_CLIENT_ID/);
});

test("builds are capped across every pass in the process", async () => {
  const { globalClaimCount, releaseGlobalIssueClaim, reserveGlobalIssueClaim, withinBuildSlots } = await import("../src/orchestrator.mjs");
  const repo = "o/slots";
  const take = (n) => reserveGlobalIssueClaim(repo, n) && (withinBuildSlots({ claimed: globalClaimCount(repo), cap: 3 }) || (releaseGlobalIssueClaim(repo, n), false));
  try {
    // A boot pass and a webhook pass interleave their claims: only three succeed.
    const results = [490, 474, 1092, 1099, 457].map(take);
    assert.deepEqual(results, [true, true, true, false, false]);
    assert.equal(globalClaimCount(repo), 3);
    releaseGlobalIssueClaim(repo, 490);
    assert.equal(take(1099), true, "a finished build frees its slot");
    assert.equal(withinBuildSlots({ claimed: 1, codingPipelines: 4, cap: 3 }), false, "builds resumed after a restart count too");
  } finally {
    for (const n of [490, 474, 1092, 1099, 457]) releaseGlobalIssueClaim(repo, n);
  }
});

test("the size check ignores a formatter's reflow of a JSON file", async () => {
  const { countChangedLines } = await import("../src/gates.mjs");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vf-size-"));
  try {
    git(tmp, "init", "-q", "--bare", "-b", "main", "origin.git");
    const w = path.join(tmp, "w");
    git(tmp, "clone", "-q", path.join(tmp, "origin.git"), w);
    const doc = { assets: Array.from({ length: 120 }, (_, i) => ({ id: `a${i}`, boundaries: ["TB1", "TB2"], paths: [`p${i}`, `q${i}`] })) };
    fs.mkdirSync(path.join(w, "docs"));
    fs.writeFileSync(path.join(w, "docs/threats.json"), JSON.stringify(doc, null, 2) + "\n");
    git(w, "add", "-A");
    git(w, "commit", "-q", "-m", "base");
    git(w, "push", "-q", "origin", "HEAD:main");
    git(w, "fetch", "-q", "origin");
    // A formatter puts short arrays on one line; one real entry is added.
    const reflowed = JSON.stringify({ assets: [...doc.assets, { id: "new", boundaries: ["TB1"], paths: ["x"] }] }, null, 2).replace(/\[\n\s+("[^"]*")(?:,\n\s+("[^"]*"))?\n\s+\]/g, (m, x, y) => `[${x}${y ? ", " + y : ""}]`);
    fs.writeFileSync(path.join(w, "docs/threats.json"), reflowed + "\n");
    const lines = await countChangedLines(w, { defaultBranch: "main" });
    assert.ok(lines > 0 && lines < 20, `counted ${lines} lines for one new entry`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("the owner's epic order: focus epic first, each epic once, pinned issues startable only when free", async () => {
  const { orderedEpics, pinnedStartable, readEpicOrder } = await import("../src/epic-order.mjs");
  assert.deepEqual(orderedEpics(1128, [1224, 1128, 1088, 974]), [1128, 1224, 1088, 974]);
  assert.deepEqual(orderedEpics(null, [1088]), [1088]);
  assert.deepEqual(orderedEpics(1128, []), [1128]);
  const labels = { blocked: "factory:blocked", needsApproval: "needs-owner-approval" };
  const open = { state: "OPEN", labels: ["factory:queued", "horizon:later"] };
  assert.equal(pinnedStartable({ issue: open, labels }), true, "a pinned issue is started even when parked");
  assert.equal(pinnedStartable({ issue: { ...open, labels: ["needs-owner-approval"] }, labels }), false);
  assert.equal(pinnedStartable({ issue: open, item: { stage: "pr_open" }, labels }), false);
  assert.equal(pinnedStartable({ issue: open, running: true, labels }), false);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vf-order-"));
  try {
    fs.writeFileSync(path.join(tmp, "focus.json"), JSON.stringify({ epic: 1128, epicOrder: [1224, "1088", "x"], focusIssues: [1140] }));
    assert.deepEqual(readEpicOrder(path.join(tmp, "state.json")), { epics: [1224, 1088], pinned: [1140] });
    assert.deepEqual(readEpicOrder(path.join(tmp, "nothing", "state.json")), { epics: [], pinned: [] });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("a criterion out of this pull request's slice counts as moved", async () => {
  const { acceptMovedCriteria } = await import("../src/finding-check.mjs");
  const verdict = { verdict: "FAIL", criteria: [{ criterion: "Part 1: wrong issuer is 400", status: "FAIL", evidence: "Out of this PR's slice (inbound receiver validation is Part 1)." }, { criterion: "Part 2", status: "PASS" }], defects: [] };
  assert.equal(acceptMovedCriteria({ verdict, hasSplitOff: true }).flippedToPass, true);
});

test("delegated decisions: parsed strictly, recorded, never looped, and written with how to undo them", async () => {
  const { delegateComment, delegateGuard, parseDelegateDecision, recordDelegated } = await import("../src/delegate.mjs");
  assert.deepEqual(parseDelegateDecision({ decision: "Owner task", instructions: "Add Email Sending: Edit to the token", reason: "credentials" }), { decision: "owner_task", instructions: "Add Email Sending: Edit to the token", reason: "credentials" });
  assert.equal(parseDelegateDecision({ decision: "discuss" }), null, "no question goes back to the owner");
  assert.equal(parseDelegateDecision(null), null);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vf-del-"));
  const stateFile = path.join(tmp, "state.json");
  try {
    const t0 = Date.parse("2026-12-01T10:00:00Z");
    assert.equal(delegateGuard(stateFile, "o/r", 7, { now: t0 }), "decide");
    recordDelegated(stateFile, "o/r", 7, { decision: "approve", reason: "x", now: t0 });
    assert.equal(delegateGuard(stateFile, "o/r", 7, { now: t0 + 3_600_000 }), "wait", "not twice in 12 hours");
    recordDelegated(stateFile, "o/r", 7, { decision: "approve", now: t0 + 13 * 3_600_000 });
    recordDelegated(stateFile, "o/r", 7, { decision: "approve", now: t0 + 26 * 3_600_000 });
    assert.equal(delegateGuard(stateFile, "o/r", 7, { now: t0 + 40 * 3_600_000 }), "owner_task", "back three times: the owner looks");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  const c = delegateComment({ decision: "close", instructions: "Already on main in ciba.ts.", reason: "done" });
  assert.match(c, /Decided by the factory: Closed/);
  assert.match(c, /reopen the issue/);
});

test("one open factory pull request per issue: the recorded one, else the newest", async () => {
  const { duplicateFactoryPrs } = await import("../src/delegate.mjs");
  const prs = [
    { number: 1496, headRefName: "factory/issue-474-break-glass-alt", updatedAt: "2026-11-30T04:38:00Z" },
    { number: 1359, headRefName: "factory/issue-474-break-glass", updatedAt: "2026-12-01T00:25:00Z" },
    { number: 1500, headRefName: "docs/threat-model-refresh-2026-11-30", updatedAt: "2026-12-01T04:22:00Z" },
    { number: 1547, headRefName: "factory/issue-1139-traffic-cap", updatedAt: "2026-12-01T04:38:00Z" },
  ];
  assert.deepEqual(duplicateFactoryPrs(prs), [{ number: 1496, issue: 474, keep: 1359 }]);
  assert.deepEqual(duplicateFactoryPrs(prs, (n) => (n === 474 ? 1496 : null)), [{ number: 1359, issue: 474, keep: 1496 }], "the recorded one wins");
});
